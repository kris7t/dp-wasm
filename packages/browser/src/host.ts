/**
 * A host worker: the browser's counterpart of a host process. The
 * coordinator starts it (see `host-workers.ts`), and it starts its VMs'
 * workers (Emscripten's pthreads too), which it seals (see `sandbox.ts`). It
 * runs the runtime adapters, so their glue, which handles everything a
 * hostile VM sends, doesn't run in the coordinator's realm; the coordinator
 * reaches it only through `RemoteVmProvider`, and stopping it stops all it
 * started.
 */
import {
  type LanguageVm,
  LocalVmProvider,
  messagePortChannel,
  RpcPeer,
  type RuntimeAdapter,
  serveVmProvider,
} from "@dp-wasm/core";

import {
  HOST_LANGUAGE,
  HOST_LANGUAGE_CHECKS,
  HOST_LANGUAGE_START,
  HostLanguageChecksParams,
  HostLanguageParams,
} from "./protocol.ts";
import { type Sandbox, sandbox } from "./sandbox.ts";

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
  /**
   * Boots a VM that answers the editor's requests, sealed like the others;
   * rejects if the sandbox wasn't given the files for it.
   */
  language?(sandbox: Sandbox): Promise<LanguageVm>;
}

/**
 * Runs in a host worker (its entry module is generated from the runtimes the
 * runner is built with): serves VMs of `runtimes` to the coordinator over
 * the port it sends. The coordinator is trusted, and asks for as
 * much as it needs.
 */
export function serveHostWorker(runtimes: readonly BrowserRuntime[]): void {
  const adapters = new Map(runtimes.map((runtime) => [runtime.adapter(sandbox()), runtime]));
  const provider = new LocalVmProvider({ adapters: [...adapters.keys()] });
  addEventListener(
    "message",
    (event: MessageEvent<unknown>) => {
      if (!(event.data instanceof MessagePort)) throw new Error("expected the coordinator's port");
      const peer = new RpcPeer(messagePortChannel(event.data), { maxIncomingRequests: Infinity });
      serveVmProvider(peer, provider);
      // The host worker of the editor's language VM runs only that.
      let language: LanguageVm | undefined;
      peer.handle(HOST_LANGUAGE_START, async (params) => {
        const runtime = [...adapters].find(([adapter]) => adapter.id === params)?.[1];
        language = await runtime?.language?.(sandbox());
        if (language === undefined) throw new Error("no language intelligence for this runtime");
        return null;
      });
      peer.handle(HOST_LANGUAGE, (params) => {
        const { request, timeoutMs } = HostLanguageParams.parse(params);
        if (language === undefined) throw new Error("the language VM isn't started");
        return language.request(request, timeoutMs);
      });
      peer.handle(HOST_LANGUAGE_CHECKS, (params) => {
        const { action, epoch } = HostLanguageChecksParams.parse(params);
        language?.[action]?.(epoch);
        return null;
      });
    },
    { once: true },
  );
}
