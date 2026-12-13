/** Run the real process pool with simulated OS operations and a supplied transport. */
import { PassThrough } from "node:stream";
import {
  type Channel,
  type Clock,
  LocalVmProvider,
  RpcPeer,
  type RuntimeAdapter,
  serveVmProvider,
} from "@dp-wasm/core";
import { JobCgroup, SandboxCgroup } from "../src/cgroup.ts";
import { JobSandbox } from "../src/confinement.ts";
import { streamChannel, type StreamChannelOptions } from "../src/ipc-channel.ts";
import { Pool, type PoolEnvironment } from "../src/process-pool.ts";

/** Connect one simulated process to the coordinator over the real framed protocol. */
export function serveRuntime(runtime: RuntimeAdapter, options: StreamChannelOptions) {
  const toHost = new PassThrough();
  const toCoordinator = new PassThrough();
  const client = streamChannel(toCoordinator, toHost, options);
  const server = streamChannel(toHost, toCoordinator, {
    maxMessageBytes: Infinity,
    maxQueuedBytes: Infinity,
  });
  const peer = new RpcPeer(server, { maxIncomingRequests: Infinity });
  serveVmProvider(peer, new LocalVmProvider({ adapters: [runtime] }));
  return { client, server, peer };
}

export interface SandboxScenario {
  userAfter?: number;
  removalFails?: boolean;
  jobRemovalFails?: boolean;
  confinement?: "none" | "failed" | "confined";
  processExitAfter?: number | "never";
}

/** The OS confirms process exit and cgroup removal separately, even after a VM reported exit. */
export function simulatedPool(
  clock: Clock,
  script: SandboxScenario,
  jobs: number,
  connect: (pid: number, events: string[], options: StreamChannelOptions) => Channel,
) {
  const events: string[] = [];
  const log: string[] = [];
  let nextPid = 1;
  let nextUid = 42;
  class Group extends SandboxCgroup {
    override add() {
      if (script.confinement === "failed") return Promise.reject(new Error("not confined"));
      events.push("confined");
      return Promise.resolve();
    }
  }
  class Job extends JobCgroup {
    override kill() {
      return Promise.resolve();
    }
    override remove() {
      events.push(script.jobRemovalFails ? "job remains" : "job removed");
      return Promise.resolve(!script.jobRemovalFails);
    }
  }
  const env: PoolEnvironment = {
    clock,
    heartbeat(ms, handler) {
      const beat = () => {
        cancel = clock.after(ms, beat);
        handler();
      };
      let cancel = clock.after(ms, beat);
      return () => {
        cancel();
      };
    },
    landlock: () => Promise.resolve({ unavailable: "simulation" }),
    confiner: () => ({
      confinement: () => Promise.resolve({ users: null, cgroup: { unavailable: "simulation" } }),
      forJob: () =>
        new JobSandbox({
          user: () => {
            events.push("user");
            const uid = nextUid++;
            const user = { uid, gid: uid };
            const delay = script.userAfter;
            if (delay === undefined) return Promise.resolve(user);
            return new Promise<typeof user>((resolve) => {
              clock.after(delay, () => {
                resolve(user);
              });
            });
          },
          releaseUser: () => events.push("release"),
          jobCgroup: () => Promise.resolve(script.confinement === "none" ? null : new Job("job")),
          hostCgroup: () => Promise.resolve(new Group("host")),
          removeHostCgroup: () =>
            new Promise<boolean>((resolve) => {
              events.push("removing");
              clock.after(2, () => {
                events.push(script.removalFails ? "remains" : "removed");
                resolve(!script.removalFails);
              });
            }),
          log: (message) => log.push(message),
        }),
    }),
    spawn() {
      events.push("spawn");
      const pid = nextPid++;
      let exited: () => void;
      return {
        pid,
        onExit(handler) {
          exited = handler;
        },
        kill() {
          events.push("kill");
          if (script.processExitAfter !== "never")
            clock.after(script.processExitAfter ?? 1, () => {
              events.push("exit");
              exited();
            });
        },
        connect: (options) => connect(pid, events, options),
      };
    },
  };
  const pool = new Pool(
    {
      jobs,
      readPaths: [],
      confine: "none",
      user: "none",
      leaseTimeoutMs: 15000,
      log: (message) => log.push(message),
    },
    env,
  );
  return { pool, events, log };
}
