/**
 * What `HostServer` assumes of its requests (`host_requests`), in the
 * `lease` abstraction: of one VM, a lease asked once, and not once a VM
 * numbered above it was; a disposal only once leased, once; the stream
 * ends once, and nothing follows its end.
 */
module by_vm_host_requests {
  import by_vm_messages.* from "./by_vm_messages"

  type LeaseHostRequestsState = { leased: bool, passed: bool, disposed: bool, closed: bool }

  pure val init: LeaseHostRequestsState = { leased: false, passed: false, disposed: false, closed: false }

  pure def accepts_requests(e: LeaseHostRequestsState, m: LeaseRequest): bool =
    not(e.closed) and match m {
      | ALease => not(e.leased) and not(e.passed)
      | ADispose => e.leased and not(e.disposed)
      | AEnd => true
      | ALeaseAbove => true
      | AInvalid => false
    }

  pure def receive_requests(e: LeaseHostRequestsState, m: LeaseRequest): LeaseHostRequestsState = match m {
    | ALease => { ...e, leased: true }
    | ADispose => { ...e, disposed: true }
    | AEnd => { ...e, closed: true }
    | ALeaseAbove => { ...e, passed: true }
    | AInvalid => e
  }
}
