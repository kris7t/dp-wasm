/**
 * Properties of the channel to an honest host (see spec/system.json), as an
 * observer of its two links: the requests as the coordinator sends them,
 * and the host's messages as the coordinator reads them.
 *
 * - `noBreach`: what the coordinator reads breaks no rule of the protocol:
 *   each message answers a request made, once, or reports the exit of a VM
 *   leased, once.
 * - `exitFirst`: it reads a VM's exit before the confirmation of its
 *   disposal, once the VM was handed out.
 * - Progress: each lease is answered, unless the coordinator closed first.
 */
module host_port {
  import vm.* from "./vm"
  import wire.* from "./wire"

  type PortView = {
    leased: int,
    disposed: Set[int],
    closed: bool,
    answered: Set[int],
    granted: Set[int],
    exited: Set[int],
    confirmed: Set[int],
    breach: bool,
    outOfOrder: bool,
  }

  pure val portInit: PortView = {
    leased: 0,
    disposed: Set(),
    closed: false,
    answered: Set(),
    granted: Set(),
    exited: Set(),
    confirmed: Set(),
    breach: false,
    outOfOrder: false,
  }

  /** The coordinator sends `f`. */
  pure def onRequest(o: PortView, f: ToHostFrame): PortView = match f {
    | ToHostMsg(m) => match m {
      | Lease(id) => { ...o, leased: id + 1 }
      | Dispose(id) => { ...o, disposed: o.disposed.union(Set(id)) }
    }
    | ToHostEnd => { ...o, closed: true }
  }

  /** Whether reading `m` breaks the protocol. */
  pure def breaks(o: PortView, m: H2C): bool = match m {
    | LeaseOk(id) => id >= o.leased or o.answered.contains(id)
    | LeaseErr(id) => id >= o.leased or o.answered.contains(id)
    | Exited(e) => e.id >= o.leased or o.exited.contains(e.id) or not(OWN_ENDS.union(Set(Disposed)).contains(e.reason))
    | DisposeOk(id) => not(o.disposed.contains(id)) or o.confirmed.contains(id)
    | _ => true
  }

  /** The coordinator reads `f`: the end of the host's stream breaks nothing. */
  pure def onReply(o: PortView, f: FromHostFrame): PortView = match f {
    | FromHostMsg(m) => onMessage(o, m)
    | FromHostEnd => o
  }

  pure def onMessage(o: PortView, m: H2C): PortView = {
    val o1 = {
      ...o,
      breach: o.breach or breaks(o, m),
      outOfOrder: o.outOfOrder or match m {
        | DisposeOk(id) => o.granted.contains(id) and not(o.exited.contains(id))
        | _ => false
      },
    }
    match m {
      | LeaseOk(id) => { ...o1, answered: o1.answered.union(Set(id)), granted: o1.granted.union(Set(id)) }
      | LeaseErr(id) => { ...o1, answered: o1.answered.union(Set(id)) }
      | Exited(e) => { ...o1, exited: o1.exited.union(Set(e.id)) }
      | DisposeOk(id) => { ...o1, confirmed: o1.confirmed.union(Set(id)) }
      | _ => o1
    }
  }

  pure def noBreach(o: PortView): bool = not(o.breach)
  pure def exitFirst(o: PortView): bool = not(o.outOfOrder)

  /** A lease waits for its answer, unless the coordinator ended its stream. */
  pure def unanswered(o: PortView, id: int): bool = id < o.leased and not(o.answered.contains(id)) and not(o.closed)

  // Witnesses: each must be violated.

  pure def noDisposalRead(o: PortView): bool = o.confirmed == Set()
  pure def noExitRead(o: PortView): bool = o.exited == Set()
}
