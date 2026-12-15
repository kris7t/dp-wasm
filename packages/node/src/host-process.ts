/**
 * Entry point of a sandbox host process: runs VMs in worker threads and
 * serves them to the coordinator over stdin and the pipe at `CHANNEL_FD`.
 * Started by the process pool under Node's permission model.
 */
import { createWriteStream } from "node:fs";

import { LocalVmProvider, RpcPeer, serveVmProvider } from "@dp-wasm/core";
import { PopcornRuntime } from "@dp-wasm/runtime-popcorn";
import { SwiplRuntime } from "@dp-wasm/runtime-swipl";

import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";
import { compilesStrings, DISABLED_FEATURES, sandboxRuntimeProblem } from "./sandbox-runtime.ts";
import { loadSwiplAssets } from "./swipl-assets.ts";
import { installWebWorkerGlobals, ShimWorker } from "./web-worker.ts";
import { waitForWorkerStop } from "./worker-stop.ts";

// Refuse to serve VMs on a runtime, or with flags, that would let them reach
// the network or evaluate JS, or as root.
// (`process.permission` is only present under --permission, whatever the types say.)
const problem = sandboxRuntimeProblem(
  process.versions.node,
  process.permission,
  { uid: process.getuid?.(), euid: process.geteuid?.() },
  compilesStrings(),
);
if (problem !== null) {
  console.error(`[host] refusing to run: ${problem}`);
  process.exit(1);
}

// A terminal's Ctrl+C reaches the whole process group: the coordinator
// handles it, stopping this process when it is ready to. Until then, this
// process keeps serving, so that its job isn't mistaken for one whose host
// process was lost. It exits when its channel closes, or is killed.
process.on("SIGINT", () => undefined);

// Only this thread may start threads: it needs --allow-worker, which a VM's
// threads would inherit, and with it they could start threads with any
// permissions, or none. Threads it starts get the permission model again,
// with the files this process may read and nothing else. A worker's options
// replace the process's permissions, so the reads are given again; and such a
// worker may also read its working directory, which the coordinator makes
// this process's code's (see `HostProcess`).
installWebWorkerGlobals({
  execArgv: [
    "--permission",
    ...process.execArgv.filter((arg) => arg.startsWith("--allow-fs-read=")),
    ...process.execArgv.filter((arg) => arg.startsWith("--conditions=")),
    ...DISABLED_FEATURES,
  ],
});

/**
 * Resolves once a terminated VM's worker has stopped, with its threads and
 * memory, so that the VM reports its exit only then (see `Vm.exited`). One
 * that doesn't stop in time would hold its memory while the next VM runs:
 * this process exits instead, and the coordinator reports it lost.
 */
async function workerStopped(worker: Worker): Promise<void> {
  if (!(worker instanceof ShimWorker)) throw new Error("not a worker of this process");
  await waitForWorkerStop(worker.stopped, (code, message) => {
    console.error(message);
    process.exit(code);
  });
}

/**
 * Seals a VM's worker once it has booted: it has all of its threads by then,
 * and a thread that asks for another after that, when the VM runs untrusted
 * code, stops the VM.
 */
function workerBooted(worker: Worker): void {
  if (!(worker instanceof ShimWorker)) throw new Error("not a worker of this process");
  worker.seal();
}

// One VM at a time, booted when leased: a VM booting next to a running one
// would take CPU from its student code (see `JobCgroup`), and one booting
// before the last one's threads have stopped would need memory for both.
const provider = new LocalVmProvider({
  adapters: [
    new PopcornRuntime({ workerStopped, workerBooted }),
    new SwiplRuntime({
      workerStopped,
      workerBooted,
      loadAssets: loadSwiplAssets,
      workerUrl: new URL(
        import.meta.filename.endsWith(".ts") ? "./swipl-worker.ts" : "./swipl-worker.js",
        import.meta.url,
      ),
    }),
  ],
});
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
