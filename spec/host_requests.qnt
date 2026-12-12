/**
 * What `HostServer` assumes of the requests on its channel (see "Concrete
 * and abstract" in docs/formal-verification.md), as a monitor of the
 * concrete messages: a lease asks for a VM with an id greater than any
 * asked before (the session numbers its VMs in order; a request that fails
 * before it is sent uses up its id); a disposal is of a VM leased, once;
 * the stream ends once, and nothing follows its end.
 */
module host_requests {
  import wire.* from "./wire"

  type HostRequestsState = { lastId: int, leased: Set[int], disposed: Set[int], ended: bool }

  pure val init: HostRequestsState = { lastId: -1, leased: Set(), disposed: Set(), ended: false }

  pure def accepts_requests(e: HostRequestsState, m: ToHostFrame): bool =
    not(e.ended) and match m {
      | ToHostMsg(c) => match c {
        | Lease(id) => id > e.lastId
        | Dispose(id) => e.leased.contains(id) and not(e.disposed.contains(id))
      }
      | ToHostEnd => true
    }

  pure def receive_requests(e: HostRequestsState, m: ToHostFrame): HostRequestsState = match m {
    | ToHostMsg(c) => match c {
      | Lease(id) => { ...e, lastId: id, leased: e.leased.union(Set(id)) }
      | Dispose(id) => { ...e, disposed: e.disposed.union(Set(id)) }
    }
    | ToHostEnd => { ...e, ended: true }
  }
}
