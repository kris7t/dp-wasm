/**
 * Properties of the channel to a host, as a concrete observer of its two
 * links: the requests as the coordinator sends them, and the host's frames
 * as the coordinator reads them. Each property is per VM (`P(o, v)`), and
 * holds of the channel if it holds of every VM.
 *
 * - `noBreach`: no frame read breaks the protocol: a reply answers a
 *   request made, once; an exit is of a VM leased, once; nothing about no
 *   VM but the end of the stream.
 * - `exitFirst`: once a VM was handed out, its exit is read before the
 *   confirmation of its disposal.
 * - Progress (`unanswered`): each lease is answered, unless the
 *   coordinator ended its stream first.
 */
module port_observer {
  import vm.* from "./vm"
  import wire.* from "./wire"

  type PortObserverState = {
    leased: Set[int],
    disposed: Set[int],
    answered: Set[int],
    granted: Set[int],
    exited: Set[int],
    confirmed: Set[int],
    /** VMs a frame about broke the protocol. */
    breached: Set[int],
    /** A frame about no VM, but the end of the stream, was read. */
    breachedGlobally: bool,
    outOfOrder: Set[int],
    closed: bool,
  }

  pure val init: PortObserverState = {
    leased: Set(),
    disposed: Set(),
    answered: Set(),
    granted: Set(),
    exited: Set(),
    confirmed: Set(),
    breached: Set(),
    breachedGlobally: false,
    outOfOrder: Set(),
    closed: false,
  }

  pure def add(s: Set[int], id: int): Set[int] = s.union(Set(id))

  pure def sent_c2h(o: PortObserverState, m: ToHostFrame): PortObserverState = match m {
    | ToHostMsg(c) => match c {
      | Lease(id) => { ...o, leased: add(o.leased, id) }
      | Dispose(id) => { ...o, disposed: add(o.disposed, id) }
    }
    | ToHostEnd => { ...o, closed: true }
  }

  /** Whether reading `h`, about VM `id`, breaks the protocol. */
  pure def breaks(o: PortObserverState, id: int, h: H2C): bool = match h {
    | LeaseOk(_) => not(o.leased.contains(id)) or o.answered.contains(id)
    | LeaseErr(_) => not(o.leased.contains(id)) or o.answered.contains(id)
    | Exited(e) => not(o.leased.contains(id)) or o.exited.contains(id) or not(OWN_ENDS.union(Set(Disposed)).contains(e.reason))
    | DisposeOk(_) => not(o.disposed.contains(id)) or o.confirmed.contains(id)
    | _ => true
  }

  pure def read_h2c(o: PortObserverState, m: FromHostFrame): PortObserverState = match m {
    | FromHostMsg(h) => {
      val id = match h {
        | LeaseOk(x) => x
        | LeaseErr(x) => x
        | DisposeOk(x) => x
        | DisposeErr(x) => x
        | Exited(e) => e.id
        | ExitedInvalid(x) => x
        | _ => -1
      }
      if (id < 0) { ...o, breachedGlobally: true }
      else {
        val o1 = {
          ...o,
          breached: if (breaks(o, id, h)) add(o.breached, id) else o.breached,
          outOfOrder: if (match h { | DisposeOk(_) => true | _ => false } and o.granted.contains(id) and not(o.exited.contains(id))) add(o.outOfOrder, id) else o.outOfOrder,
        }
        match h {
          | LeaseOk(_) => { ...o1, answered: add(o1.answered, id), granted: add(o1.granted, id) }
          | LeaseErr(_) => { ...o1, answered: add(o1.answered, id) }
          | Exited(_) => { ...o1, exited: add(o1.exited, id) }
          | DisposeOk(_) => { ...o1, confirmed: add(o1.confirmed, id) }
          | _ => o1
        }
      }
    }
    | FromHostEnd => o
  }

  pure def noBreach(o: PortObserverState, v: int): bool = not(o.breachedGlobally) and not(o.breached.contains(v))

  pure def exitFirst(o: PortObserverState, v: int): bool = not(o.outOfOrder.contains(v))

  pure def unanswered(o: PortObserverState, v: int): bool = o.leased.contains(v) and not(o.answered.contains(v)) and not(o.closed)
}
