/**
 * `HostSession`'s contract, on its port to the host only, so far (see
 * "Verifying the system by parts" in docs/formal-verification.md): a
 * stand-in, which no component refines yet, until step 2.2 of the plan
 * writes the whole contract and checks `HostSession` against it.
 *
 * It asks for VMs by fresh ids, from 0; it disposes of each VM leased at
 * most once; it may close its end at any time, and sends nothing then. It
 * reads every message until it closed.
 */
module session_contract {
  import wire.* from "./wire"

  type SessionRequests = { leased: int, disposed: Set[int], closed: bool }

  pure val sessionRequestsInit: SessionRequests = { leased: 0, disposed: Set(), closed: false }

  pure def mayAsk(s: SessionRequests, n: int, m: C2H): bool =
    not(s.closed) and match m {
      | Lease(id) => id == s.leased and id < n
      | Dispose(id) => 0.to(s.leased - 1).exclude(s.disposed).contains(id)
    }

  pure def asked(s: SessionRequests, m: C2H): SessionRequests = match m {
    | Lease(id) => { ...s, leased: id + 1 }
    | Dispose(id) => { ...s, disposed: s.disposed.union(Set(id)) }
  }

  pure def sessionClosed(s: SessionRequests): SessionRequests = { ...s, closed: true }
}
