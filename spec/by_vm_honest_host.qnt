/**
 * The contract of an honest host, in the `by_vm` abstraction (see "Concrete
 * and abstract" in docs/formal-verification.md): what the coordinator may
 * rely on about one VM's messages, and the host's own, of a host that runs
 * our code. `HostServer` refines it.
 *
 * Safety: it answers a lease once, and only one asked for; it reports the
 * VM's exit once, only of one asked for, and as `disposed` only if asked to
 * dispose of it or failing its lease; it confirms a disposal only once it
 * reported the VM's exit, or refuses its lease without having had one; it
 * sends nothing once it read the end of the coordinator's stream but the end
 * of its own, which it sends only then. Its process exits once, and only
 * once the coordinator ended its stream.
 *
 * Progress (its fair labels): it answers a lease asked, and a disposal
 * asked, unless the coordinator ended its stream first; once it did, the
 * host ends its own, and its process exits.
 */
module by_vm_honest_host {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import by_vm_messages.* from "./by_vm_messages"

  type HLease = LNotAsked | LAsked | LGranted | LRefused

  type HDisposal = DNotAsked | DAsked | DConfirmed

  type HonestHostState = {
    lease: HLease,
    exitReported: bool,
    disposal: HDisposal,
    /** Nothing more is reported of its VM: it had none, or its end was. */
    gone: bool,
    /** It read the end of the coordinator's stream. */
    closed: bool,
    /** It sent the end of its own. */
    ended: bool,
    /** Its process exited. */
    exited: bool,
  }

  type HonestHostOut = { replies: List[FromHostP], exit: List[ProcessEvent] }

  type HonestHostLabel = AnswerLease | AnswerDisposal | EndStream | ExitProcess | Unfair

  pure val FAIR: Set[HonestHostLabel] = Set(AnswerLease, AnswerDisposal, EndStream, ExitProcess)

  pure val init: HonestHostState = {
    lease: LNotAsked,
    exitReported: false,
    disposal: DNotAsked,
    gone: false,
    closed: false,
    ended: false,
    exited: false,
  }

  /** It reads every request; one of a VM numbered above its own changes nothing it promises. */
  pure def receive_requests(k: HonestHostState, m: LeaseRequest): { s: HonestHostState, out: HonestHostOut } = {
    s: match m {
      | ALease => { ...k, lease: LAsked }
      | ADispose => { ...k, disposal: DAsked }
      | AEnd => { ...k, closed: true }
      | ALeaseAbove => k
      | AInvalid => k
    },
    out: { replies: List(), exit: List() },
  }

  /** Whether it may send `m` about the VM. */
  pure def mayReply(k: HonestHostState, m: FromHostP): bool =
    not(k.closed) and match m {
      | VmLeaseOk => k.lease == LAsked and not(k.exitReported) and not(k.gone)
      | VmLeaseErr => k.lease == LAsked
      | VmExited(r) =>
        (k.lease == LAsked or k.lease == LGranted) and not(k.exitReported) and not(k.gone) and
          (OWN_ENDS.contains(r) or (r == Disposed and (k.disposal != DNotAsked or k.lease == LAsked)))
      | VmDisposeOk => k.disposal == DAsked and (k.exitReported or k.gone or k.lease == LAsked)
      | _ => false
    }

  pure def replied(k: HonestHostState, m: FromHostP): HonestHostState = match m {
    | VmLeaseOk => { ...k, lease: LGranted }
    | VmLeaseErr => { ...k, lease: LRefused, gone: true }
    | VmExited(_) => { ...k, exitReported: true }
    | VmDisposeOk => { ...k, disposal: DConfirmed, gone: true }
    | _ => k
  }

  /** The step that sends `m`'s label: an answer to what was asked, while it is. */
  pure def labelOf(k: HonestHostState, m: FromHostP): HonestHostLabel = match m {
    | VmLeaseOk => AnswerLease
    | VmLeaseErr => AnswerLease
    | VmDisposeOk => AnswerDisposal
    | VmExited(r) => if (r == Disposed and k.disposal == DAsked) AnswerDisposal else Unfair
    | _ => Unfair
  }

  pure val ABOUT: Set[FromHostP] =
    Set(VmLeaseOk, VmLeaseErr, VmDisposeOk).union(REASONS.map(r => VmExited(r)))

  pure def may_replies(k: HonestHostState, m: FromHostP): bool =
    if (m == HostEnd) k.closed and not(k.ended) else mayReply(k, m)

  pure def send_replies(k: HonestHostState, m: FromHostP): HonestHostState =
    if (m == HostEnd) { ...k, ended: true } else replied(k, m)

  pure def label_replies(k: HonestHostState, m: FromHostP): HonestHostLabel = if (m == HostEnd) EndStream else labelOf(k, m)

  pure def may_exit(k: HonestHostState, m: ProcessEvent): bool = m == PExited and k.closed and not(k.exited)

  pure def send_exit(k: HonestHostState, m: ProcessEvent): HonestHostState = { ...k, exited: true }

  pure def label_exit(k: HonestHostState, m: ProcessEvent): HonestHostLabel = ExitProcess

  pure def final(k: HonestHostState): bool = k.ended and k.exited
}
