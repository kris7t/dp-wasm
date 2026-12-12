/**
 * What `HostServer` assumes of the requests on its channel (see "Concrete
 * and abstract" in docs/formal-verification.md), as a monitor of the
 * concrete messages: a lease asks for a VM by an id never asked before (the
 * session numbers its VMs in order); a disposal is of a VM leased, once;
 * the stream ends once, and nothing follows its end.
 */
module host_requests {
  import wire.* from "./wire"

  type HostRequestsState = { leased: Set[int], disposed: Set[int], ended: bool }

  pure val init: HostRequestsState = { leased: Set(), disposed: Set(), ended: false }

  pure def accepts_requests(e: HostRequestsState, m: ToHostFrame): bool =
    not(e.ended) and match m {
      | ToHostMsg(c) => match c {
        | Lease(id) => id >= 0 and not(e.leased.contains(id))
        | Dispose(id) => e.leased.contains(id) and not(e.disposed.contains(id))
      }
      | ToHostEnd => true
    }

  pure def receive_requests(e: HostRequestsState, m: ToHostFrame): HostRequestsState = match m {
    | ToHostMsg(c) => match c {
      | Lease(id) => { ...e, leased: e.leased.union(Set(id)) }
      | Dispose(id) => { ...e, disposed: e.disposed.union(Set(id)) }
    }
    | ToHostEnd => { ...e, ended: true }
  }
}
