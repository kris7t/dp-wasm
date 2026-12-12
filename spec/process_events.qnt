/** What `HostSession` assumes of its host's process: it exits once, at any time; it may be killed at any time (by our watchdogs, which a host triggers at will). */
module process_events {
  import messages.* from "./messages"

  type ProcessEventsState = { exited: bool }

  pure val init: ProcessEventsState = { exited: false }

  pure def accepts_process(e: ProcessEventsState, m: ProcessEvent): bool = m == PKill or (m == PExited and not(e.exited))

  pure def receive_process(e: ProcessEventsState, m: ProcessEvent): ProcessEventsState = { exited: e.exited or m == PExited }
}
