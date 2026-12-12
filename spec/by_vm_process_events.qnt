/** `AnyProcess` (`process_events`) in the `by_vm` abstraction, where a process's events are to every VM. */
module by_vm_process_events {
  import messages.* from "./messages"

  type ByVmProcessEventsState = { exited: bool }

  pure val init: ByVmProcessEventsState = { exited: false }

  pure def accepts_process(e: ByVmProcessEventsState, m: ProcessEvent): bool = m == PKill or (m == PExited and not(e.exited))

  pure def receive_process(e: ByVmProcessEventsState, m: ProcessEvent): ByVmProcessEventsState = { exited: e.exited or m == PExited }
}
