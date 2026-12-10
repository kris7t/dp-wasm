/**
 * The contract of an honest host (see "Verifying the system by parts" in
 * docs/formal-verification.md): what the coordinator may rely on about the
 * messages of a host that runs our code, over the channel's ports only.
 * `HostServer`'s model (`host`) is to refine it.
 *
 * Its state is a function of the messages crossing the ports, so it is its
 * own refinement mapping: the host's obligations run it as a monitor of the
 * host's steps; the system's, as a generator that sends one message per
 * step.
 *
 * Safety: it answers each request once, and only a request made; it reports
 * a VM's exit once, only of a VM asked for, and only as `disposed` if asked
 * to dispose of it or failing its lease; it confirms a disposal only once
 * it reported the VM's exit, or refuses its lease without having had one;
 * it sends nothing else, and nothing once it read the coordinator's close.
 *
 * Progress: it reads each request, and the close; each request is
 * answered, unless the coordinator closed first.
 */
module honest_host {
  import vm.* from "./vm"
  import wire.* from "./wire"

  type HLease = LNotAsked | LAsked | LGranted | LRefused

  type HDisposal = DNotAsked | DAsked | DConfirmed

  type HView = {
    lease: HLease,
    exitReported: bool,
    disposal: HDisposal,
    /** Nothing more is reported of its VM: it had none, or its end was. */
    gone: bool,
  }

  type HonestHost = {
    vms: int -> HView,
    /** It read the coordinator's close: it sends nothing more. */
    closed: bool,
  }

  pure val noView: HView = { lease: LNotAsked, exitReported: false, disposal: DNotAsked, gone: false }

  pure def honestHostInit(n: int): HonestHost = { vms: 0.to(n - 1).mapBy(_ => noView), closed: false }

  pure def viewOf(a: HonestHost, id: int): HView = a.vms.get(id)

  pure def updView(a: HonestHost, id: int, f: HView => HView): HonestHost = { ...a, vms: a.vms.setBy(id, f) }

  // ---------------------------------------------------------------------
  // Inputs

  /** It reads a request. */
  pure def hhReceived(a: HonestHost, m: C2H): HonestHost = match m {
    | Lease(id) => updView(a, id, v => { ...v, lease: LAsked })
    | Dispose(id) => updView(a, id, v => { ...v, disposal: DAsked })
  }

  /** It reads the coordinator's close. */
  pure def hhClosed(a: HonestHost): HonestHost = { ...a, closed: true }

  // ---------------------------------------------------------------------
  // Outputs

  pure def known(a: HonestHost, id: int): bool = a.vms.keys().contains(id)

  pure def maySend(a: HonestHost, m: H2C): bool =
    not(a.closed) and match m {
      | LeaseOk(id) => known(a, id) and {
        val v = viewOf(a, id)
        v.lease == LAsked and not(v.exitReported) and not(v.gone)
      }
      | LeaseErr(id) => known(a, id) and viewOf(a, id).lease == LAsked
      | Exited(e) => known(a, e.id) and {
        val v = viewOf(a, e.id)
        (v.lease == LAsked or v.lease == LGranted) and not(v.exitReported) and not(v.gone) and
          (OWN_ENDS.contains(e.reason) or
            (e.reason == Disposed and (v.disposal != DNotAsked or v.lease == LAsked)))
      }
      | DisposeOk(id) => known(a, id) and {
        val v = viewOf(a, id)
        v.disposal == DAsked and (v.exitReported or v.gone or v.lease == LAsked)
      }
      | _ => false
    }

  pure def sent(a: HonestHost, m: H2C): HonestHost = match m {
    | LeaseOk(id) => updView(a, id, v => { ...v, lease: LGranted })
    | LeaseErr(id) => updView(a, id, v => { ...v, lease: LRefused, gone: true })
    | Exited(e) => updView(a, e.id, v => { ...v, exitReported: true })
    | DisposeOk(id) => updView(a, id, v => { ...v, disposal: DConfirmed, gone: true })
    | _ => a
  }

  // ---------------------------------------------------------------------
  // Progress: its fair steps, each enabled while `pending` holds, until it
  // doesn't (see spec/system.json). Besides these, it reads each request,
  // and the coordinator's close.

  type HostStep = AnswerLease(int) | AnswerDisposal(int)

  pure def hostSteps(n: int): Set[HostStep] =
    0.to(n - 1).map(id => AnswerLease(id)).union(0.to(n - 1).map(id => AnswerDisposal(id)))

  pure def hostPending(a: HonestHost, k: HostStep): bool =
    not(a.closed) and match k {
      | AnswerLease(id) => viewOf(a, id).lease == LAsked
      | AnswerDisposal(id) => viewOf(a, id).disposal == DAsked
    }

  /** The messages that take step `k`: a lease's answer (a refusal is always allowed), or a disposal's (its exit first, if due). */
  pure def hostAnswers(a: HonestHost, k: HostStep): Set[H2C] = match k {
    | AnswerLease(id) => Set(LeaseOk(id), LeaseErr(id)).filter(m => maySend(a, m))
    | AnswerDisposal(id) => Set(DisposeOk(id), Exited({ id: id, reason: Disposed })).filter(m => maySend(a, m))
  }
}
