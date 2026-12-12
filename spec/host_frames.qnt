/** What `HostSession` assumes of its host's frames: anything, compromised or not, until the end of its stream, which the channel makes the last. */
module host_frames {
  import vm.* from "./vm"
  import wire.* from "./wire"

  type HostFramesState = { ended: bool }

  pure val init: HostFramesState = { ended: false }

  pure def accepts_wire(e: HostFramesState, m: FromHostFrame): bool = not(e.ended)

  pure def receive_wire(e: HostFramesState, m: FromHostFrame): HostFramesState = { ended: e.ended or m == FromHostEnd }
}
