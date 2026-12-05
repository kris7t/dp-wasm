/**
 * Entry point of a sandbox host process: runs VMs in worker threads and
 * serves them to the coordinator over IPC. Started by {@link ProcessPool}
 * under Node's permission model.
 */
import { LocalVmProvider, RpcPeer, serveVmProvider } from "@dp-wasm/core";
import { PopcornRuntime } from "@dp-wasm/runtime-popcorn";
import * as z from "zod";

import { parentProcessChannel } from "./ipc-channel.ts";
import { installWebWorkerGlobals } from "./web-worker.ts";

const HostConfig = z.strictObject({ warm: z.int().nonnegative() });
export type HostConfig = z.infer<typeof HostConfig>;

installWebWorkerGlobals();

const config = HostConfig.parse(JSON.parse(process.argv[2] ?? "{}"));
const provider = new LocalVmProvider({
  adapters: [new PopcornRuntime()],
  warm: config.warm,
  onWarmError: (error) => {
    console.error("[host] warm VM failed to boot:", error);
  },
});
const peer = new RpcPeer(parentProcessChannel());
serveVmProvider(peer, provider);
peer.onClose(() => {
  void provider.close().finally(() => process.exit(0));
});
