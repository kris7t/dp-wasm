/**
 * The requesting side of an `RpcPeer` (packages/core/src/rpc.ts) over a
 * stream channel (packages/node/src/ipc-channel.ts), with requests of type
 * `r`: which wait for a reply, which failed with `RpcClosedError` and wait
 * for their handlers to run, and how far the channel has closed.
 *
 * The messages themselves travel in the state machine's queues: closing
 * this end stops it reading, and what it sent before is still delivered.
 */
module rpc {
  type Peer[r] = {
    pending: Set[r],
    rejected: Set[r],
    /** `Channel.close`: nothing more is sent or received. */
    chanClosed: bool,
    /** `RpcPeer.#closed`: requests fail at once. */
    peerClosed: bool,
    /** The channel's close handlers ran. */
    ended: bool,
  }

  pure val newPeer = { pending: Set(), rejected: Set(), chanClosed: false, peerClosed: false, ended: false }

  /** `RpcPeer.#stop`: requests waiting fail. */
  pure def stopPeer(p: Peer[r]): Peer[r] =
    if (p.peerClosed) p
    else { ...p, peerClosed: true, rejected: p.rejected.union(p.pending), pending: Set() }

  /**
   * `RpcPeer.request`: fails at once once the peer is closed; on a closed
   * channel, sending throws, which closes the peer. Whether it was sent.
   */
  pure def request(p: Peer[r], req: r): (Peer[r], bool) =
    if (p.peerClosed) ({ ...p, rejected: p.rejected.union(Set(req)) }, false)
    else if (p.chanClosed) {
      val stopped = stopPeer(p)
      ({ ...stopped, rejected: stopped.rejected.union(Set(req)) }, false)
    } else ({ ...p, pending: p.pending.union(Set(req)) }, true)

  /** `RpcPeer.close`, or the channel closing under it. */
  pure def closeChannel(p: Peer[r]): Peer[r] = { ...p, chanClosed: true }

  /** The channel's close handlers run (`RpcPeer.#shutdown`). */
  pure def endChannel(p: Peer[r]): Peer[r] = { ...stopPeer(closeChannel(p)), ended: true }

  /** A reply to `req` arrives: whether it was waiting, and the peer without it. */
  pure def answer(p: Peer[r], req: r): (Peer[r], bool) =
    ({ ...p, pending: p.pending.exclude(Set(req)) }, p.pending.contains(req))

  /** Runs the handler of a failed `req`: whether it failed, and the peer without it. */
  pure def takeRejected(p: Peer[r], req: r): (Peer[r], bool) =
    ({ ...p, rejected: p.rejected.exclude(Set(req)) }, p.rejected.contains(req))
}
