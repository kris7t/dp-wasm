/**
 * What the coordinator sends a host (see "Verifying the system by parts" in
 * docs/formal-verification.md): a monitor of the requests on the channel to
 * a host, as `HostSession` sends them. The host's model assumes it (its
 * environment assumption); `HostSession`'s model is to guarantee it.
 *
 * A lease asks for the next id, from 0; a disposal is of a VM leased, once;
 * nothing is sent once the coordinator closed its end.
 */
module to_host {
  import wire.* from "./wire"

  type ToHost = {
    /** Leases asked: ids 0 .. leased - 1. */
    leased: int,
    disposed: Set[int],
    /** The coordinator closed its end. */
    closed: bool,
  }

  pure val toHostInit: ToHost = { leased: 0, disposed: Set(), closed: false }

  /** Whether the coordinator may send `m`, of a host that serves up to `n` VMs. */
  pure def mayRequest(t: ToHost, n: int, m: C2H): bool =
    not(t.closed) and match m {
      | Lease(id) => id == t.leased and id < n
      | Dispose(id) => id < t.leased and not(t.disposed.contains(id))
    }

  pure def requested(t: ToHost, m: C2H): ToHost = match m {
    | Lease(id) => { ...t, leased: id + 1 }
    | Dispose(id) => { ...t, disposed: t.disposed.union(Set(id)) }
  }

  /** Every request the coordinator may send now. */
  pure def requests(t: ToHost, n: int): Set[C2H] =
    0.to(n - 1).map(id => Lease(id)).union(0.to(n - 1).map(id => Dispose(id))).filter(m => mayRequest(t, n, m))
}
