/**
 * Entry point of a sandbox host process: runs VMs in worker threads and
 * serves them to the coordinator over stdin and the pipe at `CHANNEL_FD`.
 * Started by the process pool under Node's permission model.
 */
import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";

import { LocalVmProvider, RpcPeer, serveVmProvider } from "@dp-wasm/core";
import { PopcornRuntime } from "@dp-wasm/runtime-popcorn";
import * as z from "zod";

import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";
import { installWebWorkerGlobals } from "./web-worker.ts";

const HostConfig = z.strictObject({ warm: z.int().nonnegative() });
export type HostConfig = z.infer<typeof HostConfig>;

// The permission model denies network access since Node 25, unless
// --allow-net is given. Refuse to run without it rather than serve VMs with
// network access (e.g. on an older Node, where `has("net")` is unknown).
if (!deniesNetwork()) {
  console.error("[host] refusing to run: Node's permission model must deny network access");
  process.exit(1);
}

installWebWorkerGlobals();

// Have the kernel's OOM killer pick this process before the coordinator when
// memory runs out outside its own cgroup, e.g. at a container's memory limit.
// Raising one's own oom_score_adj needs no privileges.
if (process.platform === "linux") {
  await writeFile("/proc/self/oom_score_adj", "1000").catch(() => undefined);
}

const config = HostConfig.parse(JSON.parse(process.argv[2] ?? "{}"));
const provider = new LocalVmProvider({
  adapters: [new PopcornRuntime()],
  warm: config.warm,
  onWarmError: (error) => {
    console.error("[host] warm VM failed to boot:", error);
  },
});
const peer = new RpcPeer(streamChannel(process.stdin, createWriteStream("", { fd: CHANNEL_FD })));
serveVmProvider(peer, provider);
peer.onClose(() => {
  void provider.close().finally(() => process.exit(0));
});

function deniesNetwork(): boolean {
  try {
    // Only present under --permission, whatever the types say.
    const permission = process.permission as typeof process.permission | undefined;
    return permission !== undefined && !permission.has("net");
  } catch {
    return false;
  }
}
