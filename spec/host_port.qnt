/**
 * Properties of the channel to an honest host (see spec/system.json), as an
 * observer of its two links, indexed by lease: the requests as the
 * coordinator sends them, and the host's messages as the coordinator reads
 * them.
 *
 * - `noBreach`: what the coordinator reads breaks no rule of the protocol:
 *   each message about a VM answers a request made, once, or reports the
 *   exit of a VM leased, once; nothing global but the end of the stream.
 * - `exitFirst`: it reads a VM's exit before the confirmation of its
 *   disposal, once the VM was handed out.
 * - Progress: each lease is answered, unless the coordinator ended its
 *   stream first.
 */
module host_port {
  import vm.* from "./vm"
  import wire.* from "./wire"

  type PortShared = { closed: bool, breach: bool }

  type PortVm = {
    leased: bool,
    disposed: bool,
    answered: bool,
    granted: bool,
    exited: bool,
    confirmed: bool,
    breach: bool,
    outOfOrder: bool,
  }

  pure val portSharedInit: PortShared = { closed: false, breach: false }

  pure val portVmInit: PortVm = {
    leased: false,
    disposed: false,
    answered: false,
    granted: false,
    exited: false,
    confirmed: false,
    breach: false,
    outOfOrder: false,
  }

  /** The coordinator sends a request about a VM. */
  pure def onRequest(v: PortVm, m: ToHostP): PortVm = match m {
    | VmLease => { ...v, leased: true }
    | VmDispose => { ...v, disposed: true }
    | CoordinatorEnd => v
  }

  /** The coordinator ends its stream. */
  pure def onEnd(g: PortShared, m: ToHostP): PortShared = if (m == CoordinatorEnd) { ...g, closed: true } else g

  /** Whether reading `m` about a VM breaks the protocol. */
  pure def breaks(v: PortVm, m: FromHostP): bool = match m {
    | VmLeaseOk => not(v.leased) or v.answered
    | VmLeaseErr => not(v.leased) or v.answered
    | VmExited(r) => not(v.leased) or v.exited or not(OWN_ENDS.union(Set(Disposed)).contains(r))
    | VmDisposeOk => not(v.disposed) or v.confirmed
    | _ => true
  }

  /** The coordinator reads `m` about a VM. */
  pure def onReply(v: PortVm, m: FromHostP): PortVm = {
    val v1 = {
      ...v,
      breach: v.breach or breaks(v, m),
      outOfOrder: v.outOfOrder or (m == VmDisposeOk and v.granted and not(v.exited)),
    }
    match m {
      | VmLeaseOk => { ...v1, answered: true, granted: true }
      | VmLeaseErr => { ...v1, answered: true }
      | VmExited(_) => { ...v1, exited: true }
      | VmDisposeOk => { ...v1, confirmed: true }
      | _ => v1
    }
  }

  /** The coordinator reads a global message: only the end of the host's stream breaks nothing. */
  pure def onGlobalReply(g: PortShared, m: FromHostP): PortShared = { ...g, breach: g.breach or m != HostEnd }

  pure def noBreach(g: PortShared, v: PortVm): bool = not(g.breach) and not(v.breach)
  pure def exitFirst(g: PortShared, v: PortVm): bool = not(v.outOfOrder)

  /** A lease waits for its answer, unless the coordinator ended its stream. */
  pure def unanswered(g: PortShared, v: PortVm): bool = v.leased and not(v.answered) and not(g.closed)

  // Witnesses: each must be violated.

  pure def noDisposalRead(g: PortShared, v: PortVm): bool = not(v.confirmed)
  pure def noExitRead(g: PortShared, v: PortVm): bool = not(v.exited)
}
