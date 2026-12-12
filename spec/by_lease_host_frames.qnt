/** `AnyHost` (`host_frames`) in the `by_lease` abstraction: anything until the end of the host's stream. */
module by_lease_host_frames {
  import by_lease_messages.* from "./by_lease_messages"

  type ByLeaseHostFramesState = { ended: bool }

  pure val init: ByLeaseHostFramesState = { ended: false }

  pure def accepts_wire(e: ByLeaseHostFramesState, m: HostTold): bool = not(e.ended)

  pure def receive_wire(e: ByLeaseHostFramesState, m: HostTold): ByLeaseHostFramesState = { ended: e.ended or m == HeardEnd }
}
