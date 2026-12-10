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

  /**
   * What travels on the channel to a host: a request, or the end of the
   * stream, sent once the coordinator closed its end (nothing follows it).
   */
  type ToHostFrame = ToHostMsg(C2H) | ToHostEnd

  /** What travels on the channel from a host: a message, or the end of the stream, sent as it exits. */
  type FromHostFrame = FromHostMsg(H2C) | FromHostEnd

  /**
   * Payloads on the channel to a host, for parts indexed by lease (see
   * "Reducing over leases" in docs/formal-verification.md): the framework
   * tags each with the lease it is about, or with none. About a lease: a
   * request for its VM, or to dispose of it. Global: the end of the stream.
   */
  type ToHostP = VmLease | VmDispose | CoordinatorEnd

  /**
   * Payloads on the channel from a host. About a lease: the answers, and its
   * VM's exit. Global: what isn't about a VM, and the end of the stream.
   */
  type FromHostP =
    | VmLeaseOk
    | VmLeaseErr
    | VmDisposeOk
    | VmDisposeErr
    | VmExited(Reason)
    | VmExitedInvalid
    | HostGarbage
    | HostRequest
    | HostOversized
    | HostEnd

  pure val TO_HOST_ABOUT: Set[ToHostP] = Set(VmLease, VmDispose)
  pure val TO_HOST_GLOBAL: Set[ToHostP] = Set(CoordinatorEnd)
  pure val FROM_HOST_ABOUT: Set[FromHostP] =
    Set(VmLeaseOk, VmLeaseErr, VmDisposeOk, VmDisposeErr, VmExitedInvalid).union(REASONS.map(r => VmExited(r)))
  pure val FROM_HOST_GLOBAL: Set[FromHostP] = Set(HostGarbage, HostRequest, HostOversized, HostEnd)

  /** The payload of `m`, about its VM, without its id. */
  pure def vmPayload(m: H2C): FromHostP = match m {
    | LeaseOk(_) => VmLeaseOk
    | LeaseErr(_) => VmLeaseErr
    | DisposeOk(_) => VmDisposeOk
    | DisposeErr(_) => VmDisposeErr
    | Exited(e) => VmExited(e.reason)
    | ExitedInvalid(_) => VmExitedInvalid
    | Garbage => HostGarbage
    | Request => HostRequest
    | Oversized => HostOversized
  }

  /** Every frame a host may send about the VMs `ids`. */
  pure def anyFromHost(ids: Set[int]): Set[FromHostFrame] = anyMessage(ids).map(m => FromHostMsg(m)).union(Set(FromHostEnd))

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
