/** `AnyHost` (`host_frames`) in the `by_vm` abstraction: anything until the end of the host's stream. */
module by_vm_host_frames {
  import vm.* from "./vm"
  import wire.* from "./wire"

  type ByVmHostFramesState = { ended: bool }

  pure val init: ByVmHostFramesState = { ended: false }

  pure def accepts_wire(e: ByVmHostFramesState, m: FromHostP): bool = not(e.ended)

  pure def receive_wire(e: ByVmHostFramesState, m: FromHostP): ByVmHostFramesState = { ended: e.ended or m == HostEnd }
}
