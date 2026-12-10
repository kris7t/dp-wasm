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
 * it sends nothing else, and nothing once it read the end of the
 * coordinator's stream but the end of its own, which it sends only then.
 *
 * Progress: it reads each frame; it answers each request, unless the
 * coordinator ended its stream first; once it did, the host ends its own.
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
    /** It read the end of the coordinator's stream: it sends nothing more but the end of its own. */
    closed: bool,
    /** It sent the end of its stream: it exited. */
    ended: bool,
  }

  pure val noView: HView = { lease: LNotAsked, exitReported: false, disposal: DNotAsked, gone: false }

  pure def honestHostInit(n: int): HonestHost = { vms: 0.to(n - 1).mapBy(_ => noView), closed: false, ended: false }

  pure def viewOf(a: HonestHost, id: int): HView = a.vms.get(id)

  pure def updView(a: HonestHost, id: int, f: HView => HView): HonestHost = { ...a, vms: a.vms.setBy(id, f) }

  // ---------------------------------------------------------------------
  // Inputs

  /** It reads a request, or the end of the coordinator's stream. */
  pure def hhReceived(a: HonestHost, f: ToHostFrame): HonestHost = match f {
    | ToHostMsg(m) => match m {
      | Lease(id) => updView(a, id, v => { ...v, lease: LAsked })
      | Dispose(id) => updView(a, id, v => { ...v, disposal: DAsked })
    }
    | ToHostEnd => { ...a, closed: true }
  }

  // ---------------------------------------------------------------------
  // Outputs

  pure def known(a: HonestHost, id: int): bool = a.vms.keys().contains(id)

  pure def mayReply(a: HonestHost, m: H2C): bool =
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

  pure def replied(a: HonestHost, m: H2C): HonestHost = match m {
    | LeaseOk(id) => updView(a, id, v => { ...v, lease: LGranted })
    | LeaseErr(id) => updView(a, id, v => { ...v, lease: LRefused, gone: true })
    | Exited(e) => updView(a, e.id, v => { ...v, exitReported: true })
    | DisposeOk(id) => updView(a, id, v => { ...v, disposal: DConfirmed, gone: true })
    | _ => a
  }

  /** It may end its stream only once the coordinator ended its own: it exits then. */
  pure def maySend(a: HonestHost, f: FromHostFrame): bool = match f {
    | FromHostMsg(m) => mayReply(a, m)
    | FromHostEnd => a.closed and not(a.ended)
  }

  pure def sent(a: HonestHost, f: FromHostFrame): HonestHost = match f {
    | FromHostMsg(m) => replied(a, m)
    | FromHostEnd => { ...a, ended: true }
  }

  /** Every frame a host may send about the VMs `ids`. */
  pure def anyFrame(ids: Set[int]): Set[FromHostFrame] = anyMessage(ids).map(m => FromHostMsg(m)).union(Set(FromHostEnd))

  // ---------------------------------------------------------------------
  // Progress: its fair steps, each enabled while `pending` holds, until it
  // doesn't (see spec/system.json). Besides these, it reads each frame.

  type HonestStep = AnswerLease(int) | AnswerDisposal(int) | EndStream

  pure def hostSteps(n: int): Set[HonestStep] =
    0.to(n - 1).map(id => AnswerLease(id)).union(0.to(n - 1).map(id => AnswerDisposal(id))).union(Set(EndStream))

  pure def hostPending(a: HonestHost, k: HonestStep): bool = match k {
    | AnswerLease(id) => not(a.closed) and viewOf(a, id).lease == LAsked
    | AnswerDisposal(id) => not(a.closed) and viewOf(a, id).disposal == DAsked
    | EndStream => a.closed and not(a.ended)
  }

  /** The messages that take step `k`: a lease's answer (a refusal is always allowed), or a disposal's (its exit first, if due). */
  pure def hostAnswers(a: HonestHost, k: HonestStep): Set[FromHostFrame] = match k {
    | AnswerLease(id) => Set(LeaseOk(id), LeaseErr(id)).filter(m => mayReply(a, m)).map(m => FromHostMsg(m))
    | AnswerDisposal(id) =>
      Set(DisposeOk(id), Exited({ id: id, reason: Disposed })).filter(m => mayReply(a, m)).map(m => FromHostMsg(m))
    | EndStream => Set(FromHostEnd)
  }
}
