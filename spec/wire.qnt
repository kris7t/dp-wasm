/**
 * Messages between the coordinator's `HostSession` and a host's
 * `HostServer` (packages/core/src/remote/wire.ts), as far as the models
 * tell them apart.
 */
module wire {
  import vm.* from "./vm"

  /** Coordinator to host: requests. */
  type C2H = Lease(int) | Dispose(int)

  /** Host to coordinator. */
  type H2C =
    | LeaseOk(int)
    | LeaseErr(int)
    | DisposeOk(int)
    | DisposeErr(int)
    | Exited({ id: int, reason: Reason })
    // An `exited` event with a valid `vmId` that fails `ExitedEvent`.
    | ExitedInvalid(int)
    // A message that isn't one of the protocol's (`RpcMessage`): ignored.
    | Garbage
    // A request: a student host may send none (`graderRequests: 0`).
    | Request
    // A frame over `maxMessageBytes`: refused from its header.
    | Oversized

  /** Every request about the VMs `ids`. */
  pure def anyRequest(ids: Set[int]): Set[C2H] = ids.map(id => Lease(id)).union(ids.map(id => Dispose(id)))

  /** Everything a host can send about the VMs `ids`. */
  pure def anyMessage(ids: Set[int]): Set[H2C] =
    ids.map(id => LeaseOk(id))
      .union(ids.map(id => LeaseErr(id)))
      .union(ids.map(id => DisposeOk(id)))
      .union(ids.map(id => DisposeErr(id)))
      .union(tuples(ids, REASONS).map(((id, reason)) => Exited({ id: id, reason: reason })))
      .union(ids.map(id => ExitedInvalid(id)))
      .union(Set(Garbage, Request, Oversized))
}
