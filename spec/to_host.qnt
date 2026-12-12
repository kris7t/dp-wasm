/**
 * What the coordinator sends a host (see "Verifying the system by parts" in
 * docs/formal-verification.md): a monitor of the requests on the channel to
 * a host, which `HostServer` assumes (its environment assumption), and
 * `HostSession`'s contract must imply. It is indexed by lease (see
 * "Reducing over leases").
 *
 * A lease asks for a VM not asked for before; a disposal is of a VM asked
 * for, once; the stream ends once, and nothing follows its end.
 */
module to_host {
  import wire.* from "./wire"

  type ToHostShared = { closed: bool }

  type ToHostEntry = { leased: bool, disposed: bool }

  pure val toHostSharedInit: ToHostShared = { closed: false }

  pure val toHostEntryInit: ToHostEntry = { leased: false, disposed: false }

  /** Representatives of the other leases' entries: some lease may be leased, or disposed of. */
  pure val TO_HOST_REPS: Set[ToHostEntry] = Set(toHostEntryInit, { leased: true, disposed: false })

  /** Whether the coordinator may send `m` about a VM. */
  pure def mayRequest(g: ToHostShared, e: ToHostEntry, m: ToHostP): bool =
    not(g.closed) and match m {
      | VmLease => not(e.leased)
      | VmDispose => e.leased and not(e.disposed)
      | CoordinatorEnd => false
    }

  pure def requested(e: ToHostEntry, m: ToHostP): ToHostEntry = match m {
    | VmLease => { ...e, leased: true }
    | VmDispose => { ...e, disposed: true }
    | CoordinatorEnd => e
  }

  /** Globally, the coordinator only ends its stream, once. */
  pure def mayEnd(g: ToHostShared, m: ToHostP): bool = m == CoordinatorEnd and not(g.closed)

  pure def ended(g: ToHostShared, m: ToHostP): ToHostShared = { closed: true }
}
