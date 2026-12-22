/**
 * Noticing that a worker is gone or stuck. Browsers tell no one when a worker
 * ends, a frame is removed or their process crashes, only when a worker has
 * an uncaught error (measured with Chromium 158: not even the `close` event
 * of a `MessagePort` tells); so whoever needs one keeps asking it.
 */
import type { Clock, RpcPeer } from "@dp-wasm/core";

const HEARTBEAT_MS = 5_000;
/** Loading its modules takes the longest. */
const START_TIMEOUT_MS = 30_000;

/**
 * Pings the other end of `peer`, first once it starts and then regularly,
 * and calls `lost` if it doesn't answer in time. Returns what stops this.
 */
export function watch(peer: RpcPeer, clock: Clock, lost: (reason: string) => void): () => void {
  let cancel: () => void = () => undefined;
  let stopped = false;
  const ping = (timeoutMs: number, reason: string) => {
    cancel = clock.after(timeoutMs, () => {
      lost(reason);
    });
    peer.request("ping", null).then(
      () => {
        cancel();
        if (stopped) return;
        cancel = clock.after(HEARTBEAT_MS, () => {
          ping(HEARTBEAT_MS, "it stopped answering");
        });
      },
      // Whoever closed the peer knows.
      () => {
        cancel();
      },
    );
  };
  ping(START_TIMEOUT_MS, `it didn't start within ${String(START_TIMEOUT_MS)} ms`);
  return () => {
    stopped = true;
    cancel();
  };
}
