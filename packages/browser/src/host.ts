/**
 * A host context: the browser's counterpart of a host process. Each is a
 * sandbox frame inside the coordinator's frame, with an opaque origin of its
 * own, whose entry module only starts a worker, the host worker, and hands
 * it the port the coordinator sent. The host worker runs the runtime
 * adapters, and its VMs' workers (Emscripten's pthreads too) are started
 * from it, which it seals (see `sandbox.ts`). So the adapters' glue, which handles everything a hostile VM
 * sends, runs neither in the coordinator's realm nor in a window; the
 * coordinator reaches it only through `RemoteVmProvider`, and removing the
 * frame stops all of it.
 */
import {
  LocalVmProvider,
  messagePortChannel,
  RpcPeer,
  type RuntimeAdapter,
  serveVmProvider,
} from "@dp-wasm/core";

import { ENTRIES } from "./files.ts";
import { HOST_FAILED, HOST_READY, HostConnect } from "./protocol.ts";
import { type Sandbox, sandbox, sandboxUrl } from "./sandbox.ts";

/**
 * A runtime in the browser: what a host worker needs to run its VMs. Its
 * module's default export; the files its VMs need are the sandbox's (see
 * `BrowserRuntimeBuild` in `build/vite-plugin.ts`).
 */
export interface BrowserRuntime {
  /**
   * Creates the runtime's adapter in a host worker, which may make no
   * requests. It seals each VM's worker once the VM has booted (`Sandbox.seal`).
   */
  adapter(sandbox: Sandbox): RuntimeAdapter;
}

/**
 * Runs in a host frame: starts the host worker, tells the coordinator the
 * frame is ready, and passes the port it answers with on to the worker. If
 * the worker fails, it tells the coordinator, which removes the frame.
 */
export function serveHostFrame(): void {
  const worker = new Worker(sandboxUrl(ENTRIES.hostWorker), {
    type: "module",
    name: "dp-wasm-host",
  });
  worker.addEventListener("error", (event) => {
    window.parent.postMessage(
      { type: HOST_FAILED, detail: event.message || "the host failed" },
      "*",
    );
  });
  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent || !HostConnect.safeParse(event.data).success) return;
    const [port] = event.ports;
    if (port === undefined) return;
    removeEventListener("message", onMessage);
    worker.postMessage(port, [port]);
  };
  addEventListener("message", onMessage);
  window.parent.postMessage({ type: HOST_READY }, "*");
}

/**
 * Runs in a host worker (its entry module is generated from the runtimes the
 * runner is built with): serves VMs of `runtimes` to the coordinator over
 * the port its frame passes on. The coordinator is trusted, and asks for as
 * much as it needs.
 */
export function serveHostWorker(runtimes: readonly BrowserRuntime[]): void {
  const provider = new LocalVmProvider({
    adapters: runtimes.map((runtime) => runtime.adapter(sandbox())),
  });
  addEventListener(
    "message",
    (event: MessageEvent<unknown>) => {
      if (!(event.data instanceof MessagePort)) throw new Error("expected the coordinator's port");
      const peer = new RpcPeer(messagePortChannel(event.data), { maxIncomingRequests: Infinity });
      serveVmProvider(peer, provider);
    },
    { once: true },
  );
}
