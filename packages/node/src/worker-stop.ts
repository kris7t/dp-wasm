import { type Clock, systemClock } from "@dp-wasm/core";

/** The host must give up before the coordinator's independent VM stop deadline. */
const WORKER_STOP_MS = 5_000;

/** Wait for every thread to exit before allowing another VM to use its memory. */
export async function waitForWorkerStop(
  stopped: Promise<void>,
  exit: (code: number, message: string) => void,
  clock: Clock = systemClock,
): Promise<void> {
  const cancel = clock.after(WORKER_STOP_MS, () => {
    exit(1, `[host] a VM's threads didn't stop within ${String(WORKER_STOP_MS)} ms`);
  });
  await stopped;
  cancel();
}
