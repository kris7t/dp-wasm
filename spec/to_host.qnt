/**
 * What the coordinator sends a host (see "Verifying the system by parts" in
 * docs/formal-verification.md): a monitor of the requests on the channel to
 * a host, which `HostServer` assumes (its environment assumption), and
 * `HostSession`'s contract must imply.
 *
 * A lease asks for the next id, from 0; a disposal is of a VM leased, once;
 * the stream ends once, and nothing follows its end.
 */
module to_host {
  import wire.* from "./wire"

  type ToHost = {
    /** Leases asked: ids 0 .. leased - 1. */
    leased: int,
    disposed: Set[int],
    /** The coordinator ended its stream. */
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

  /** Whether the coordinator may send frame `f`: a request, or the end of its stream, once. */
  pure def mayFrame(t: ToHost, n: int, f: ToHostFrame): bool = match f {
    | ToHostMsg(m) => mayRequest(t, n, m)
    | ToHostEnd => not(t.closed)
  }

  pure def frameSent(t: ToHost, f: ToHostFrame): ToHost = match f {
    | ToHostMsg(m) => requested(t, m)
    | ToHostEnd => { ...t, closed: true }
  }

  /** Every frame to a host about the VMs `ids`. */
  pure def anyToHost(ids: Set[int]): Set[ToHostFrame] = anyRequest(ids).map(m => ToHostMsg(m)).union(Set(ToHostEnd))
}
