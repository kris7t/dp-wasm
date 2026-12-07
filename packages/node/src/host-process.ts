/**
 * Entry point of a sandbox host process: runs VMs in worker threads and
 * serves them to the coordinator over stdin and the pipe at `CHANNEL_FD`.
 * Started by the process pool under Node's permission model.
 */
import { createWriteStream } from "node:fs";

import { LocalVmProvider, RpcPeer, serveVmProvider } from "@dp-wasm/core";
import { PopcornRuntime } from "@dp-wasm/runtime-popcorn";

import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";
import { sandboxRuntimeProblem } from "./sandbox-runtime.ts";
import { installWebWorkerGlobals, ShimWorker } from "./web-worker.ts";

/** How long a terminated VM's threads may take to stop. */
const WORKER_STOP_MS = 5_000;

// Refuse to serve VMs on a runtime, or with flags, that would let them reach
// the network, or as root.
// (`process.permission` is only present under --permission, whatever the types say.)
const problem = sandboxRuntimeProblem(process.versions.node, process.permission, {
  uid: process.getuid?.(),
  euid: process.geteuid?.(),
});
if (problem !== null) {
  console.error(`[host] refusing to run: ${problem}`);
  process.exit(1);
}

// A terminal's Ctrl+C reaches the whole process group: the coordinator
// handles it, stopping this process when it is ready to. Until then, this
// process keeps serving, so that its job isn't mistaken for one whose host
// process was lost. It exits when its channel closes, or is killed.
process.on("SIGINT", () => undefined);

installWebWorkerGlobals();

/**
 * Resolves once a terminated VM's worker has stopped, with its threads and
 * memory, so that the VM reports its exit only then (see `Vm.exited`). One
 * that doesn't stop in time would hold its memory while the next VM runs:
 * this process exits instead, and the coordinator reports it lost.
 */
async function workerStopped(worker: Worker): Promise<void> {
  if (!(worker instanceof ShimWorker)) throw new Error("not a worker of this process");
  const timer = setTimeout(() => {
    console.error(`[host] a VM's threads didn't stop within ${String(WORKER_STOP_MS)} ms`);
    process.exit(1);
  }, WORKER_STOP_MS);
  await worker.stopped;
  clearTimeout(timer);
}

// One VM at a time, booted when leased: a VM booting next to a running one
// would take CPU from its student code (see `JobCgroup`), and one booting
// before the last one's threads have stopped would need memory for both.
const provider = new LocalVmProvider({ adapters: [new PopcornRuntime({ workerStopped })] });
// The coordinator is trusted: what it sends is not limited.
const channel = streamChannel(process.stdin, createWriteStream("", { fd: CHANNEL_FD }), {
  maxMessageBytes: Infinity,
  maxQueuedBytes: Infinity,
});
const peer = new RpcPeer(channel, { maxIncomingRequests: Infinity });
serveVmProvider(peer, provider);
peer.onClose(() => {
  void provider.close().finally(() => process.exit(0));
});
