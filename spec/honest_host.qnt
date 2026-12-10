/**
 * The contract of an honest host (see "Verifying the system by parts" in
 * docs/formal-verification.md): what the coordinator may rely on about the
 * messages of a host that runs our code, over the channel's ports only.
 * `HostServer`'s model (`host`) is to refine it. It is indexed by lease (see
 * "Reducing over leases"): a shared state, and a view per VM.
 *
 * Safety: it answers each request once, and only a request made; it reports
 * a VM's exit once, only of a VM asked for, and only as `disposed` if asked
 * to dispose of it or failing its lease; it confirms a disposal only once
 * it reported the VM's exit, or refuses its lease without having had one;
 * it sends nothing else, and nothing once it read the end of the
 * coordinator's stream but the end of its own, which it sends only then.
 * Its process exits once, and only once the coordinator ended its stream.
 *
 * Progress: it reads each message; it answers each request, unless the
 * coordinator ended its stream first; once it did, the host ends its own,
 * and its process exits.
 */
module honest_host {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"

  type HLease = LNotAsked | LAsked | LGranted | LRefused

  type HDisposal = DNotAsked | DAsked | DConfirmed

  type HView = {
    lease: HLease,
    exitReported: bool,
    disposal: HDisposal,
    /** Nothing more is reported of its VM: it had none, or its end was. */
    gone: bool,
  }

  type HonestShared = {
    /** It read the end of the coordinator's stream. */
    closed: bool,
    /** It sent the end of its stream. */
    ended: bool,
    /** Its process exited. */
    exited: bool,
  }

  pure val noView: HView = { lease: LNotAsked, exitReported: false, disposal: DNotAsked, gone: false }

  pure val honestSharedInit: HonestShared = { closed: false, ended: false, exited: false }

  pure val ALL_VIEWS: Set[HView] = {
    val bools = Set(false, true)
    tuples(Set(LNotAsked, LAsked, LGranted, LRefused), bools, Set(DNotAsked, DAsked, DConfirmed), bools)
      .map(((lease, reported, disposal, gone)) => { lease: lease, exitReported: reported, disposal: disposal, gone: gone })
  }

  // ---------------------------------------------------------------------
  // Inputs

  /** It reads a request about a VM. */
  pure def hhAbout(v: HView, m: ToHostP): HView = match m {
    | VmLease => { ...v, lease: LAsked }
    | VmDispose => { ...v, disposal: DAsked }
    | CoordinatorEnd => v
  }

  /** It reads the end of the coordinator's stream. */
  pure def hhGlobal(g: HonestShared, m: ToHostP): HonestShared = match m {
    | CoordinatorEnd => { ...g, closed: true }
    | _ => g
  }

  // ---------------------------------------------------------------------
  // Outputs

  pure def mayReply(g: HonestShared, v: HView, m: FromHostP): bool =
    not(g.closed) and match m {
      | VmLeaseOk => v.lease == LAsked and not(v.exitReported) and not(v.gone)
      | VmLeaseErr => v.lease == LAsked
      | VmExited(r) =>
        (v.lease == LAsked or v.lease == LGranted) and not(v.exitReported) and not(v.gone) and
          (OWN_ENDS.contains(r) or (r == Disposed and (v.disposal != DNotAsked or v.lease == LAsked)))
      | VmDisposeOk => v.disposal == DAsked and (v.exitReported or v.gone or v.lease == LAsked)
      | _ => false
    }

  pure def replied(v: HView, m: FromHostP): HView = match m {
    | VmLeaseOk => { ...v, lease: LGranted }
    | VmLeaseErr => { ...v, lease: LRefused, gone: true }
    | VmExited(_) => { ...v, exitReported: true }
    | VmDisposeOk => { ...v, disposal: DConfirmed, gone: true }
    | _ => v
  }

  /** Globally, it only ends its stream, once the coordinator ended its own. */
  pure def mayReplyGlobal(g: HonestShared, m: FromHostP): bool = m == HostEnd and g.closed and not(g.ended)

  pure def repliedGlobal(g: HonestShared, m: FromHostP): HonestShared = if (m == HostEnd) { ...g, ended: true } else g

  /** Its process exits once, and only once the coordinator ended its stream. */
  pure def mayExit(g: HonestShared, e: ProcessEvent): bool = e == PExited and g.closed and not(g.exited)

  pure def exitSent(g: HonestShared, e: ProcessEvent): HonestShared = { ...g, exited: true }

  // ---------------------------------------------------------------------
  // Progress: its fair steps, each enabled while pending, until it isn't.
  // Besides these, it reads each message.

  type HonestStep = AnswerLease | AnswerDisposal

  pure val HONEST_STEPS: Set[HonestStep] = Set(AnswerLease, AnswerDisposal)

  pure def hostPending(g: HonestShared, v: HView, k: HonestStep): bool =
    not(g.closed) and match k {
      | AnswerLease => v.lease == LAsked
      | AnswerDisposal => v.disposal == DAsked
    }

  /** The messages that take step `k`: a lease's answer (a refusal is always allowed), or a disposal's (its exit first, if due). */
  pure def hostAnswers(g: HonestShared, v: HView, k: HonestStep): Set[FromHostP] = match k {
    | AnswerLease => Set(VmLeaseOk, VmLeaseErr).filter(m => mayReply(g, v, m))
    | AnswerDisposal => Set(VmDisposeOk, VmExited(Disposed)).filter(m => mayReply(g, v, m))
  }

  type HonestGlobalStep = EndStream | ExitProcess

  pure val HONEST_GLOBAL_STEPS: Set[HonestGlobalStep] = Set(EndStream, ExitProcess)

  pure def hostGlobalPending(g: HonestShared, k: HonestGlobalStep): bool = match k {
    | EndStream => g.closed and not(g.ended)
    | ExitProcess => g.closed and not(g.exited)
  }

  pure def hostGlobalReplies(g: HonestShared, k: HonestGlobalStep): Set[FromHostP] =
    if (k == EndStream) Set(HostEnd) else Set()

  pure def hostGlobalExits(g: HonestShared, k: HonestGlobalStep): Set[ProcessEvent] =
    if (k == ExitProcess) Set(PExited) else Set()
}
