/** `PoolStops` (`pool_events`) in the `by_vm` abstraction. */
module by_vm_pool_events {
  import messages.* from "./messages"

  type ByVmPoolEventsState = { stopped: bool }

  pure val init: ByVmPoolEventsState = { stopped: false }

  pure def accepts_pool(e: ByVmPoolEventsState, m: ProcessEvent): bool = m == PStop and not(e.stopped)

  pure def receive_pool(e: ByVmPoolEventsState, m: ProcessEvent): ByVmPoolEventsState = { stopped: true }
}
