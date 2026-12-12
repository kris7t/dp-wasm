/** What `HostSession` assumes of its pool: it stops the host once, at any time. */
module pool_events {
  import messages.* from "./messages"

  type PoolEventsState = { stopped: bool }

  pure val init: PoolEventsState = { stopped: false }

  pure def accepts_pool(e: PoolEventsState, m: ProcessEvent): bool = m == PStop and not(e.stopped)

  pure def receive_pool(e: PoolEventsState, m: ProcessEvent): PoolEventsState = { stopped: true }
}
