/**
 * What a VM is to whoever leases one (packages/core/src/vm.ts): shared by
 * the models of everything that owns VMs.
 */
module vm {
  /** `VmExitReason`. */
  type Reason = Disposed | Crashed | Timeout | OutputLimit | HostLost | Unconfirmed

  pure val REASONS: Set[Reason] = Set(Disposed, Crashed, Timeout, OutputLimit, HostLost, Unconfirmed)

  /** The ends a VM comes to by itself, as the code it runs makes it. */
  pure val OWN_ENDS: Set[Reason] = Set(Crashed, Timeout, OutputLimit)

  /** `Vm.exited`, once settled. */
  type Exit = NoExit | Ended(Reason)

  pure def isEnded(e: Exit): bool = e != NoExit
}
