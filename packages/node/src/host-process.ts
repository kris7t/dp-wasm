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
import { sandboxRuntimeProblem } from "./sandbox-runtime.ts";
import { installWebWorkerGlobals } from "./web-worker.ts";

const HostConfig = z.strictObject({
  warm: z.int().nonnegative(),
  prewarm: z
    .strictObject({
      runtime: z.string(),
      options: z.strictObject({
        role: z.enum(["student", "grader"]),
        memoryBytes: z.int().positive(),
        outputBytes: z.int().positive(),
        payloadBytes: z.int().positive(),
      }),
    })
    .optional(),
});
export type HostConfig = z.infer<typeof HostConfig>;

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
// Boot the job's first VM while the job is still waiting for this process.
if (config.prewarm !== undefined) {
  provider.prewarm(config.prewarm.runtime, config.prewarm.options);
}
const peer = new RpcPeer(streamChannel(process.stdin, createWriteStream("", { fd: CHANNEL_FD })));
serveVmProvider(peer, provider);
peer.onClose(() => {
  void provider.close().finally(() => process.exit(0));
});
