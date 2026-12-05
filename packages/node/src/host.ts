/**
 * The coordinator's side of one sandbox host process (see `host-process.ts`
 * for the process itself): spawning it under Node's permission model,
 * supervising it with heartbeats, and stopping it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import {
  type Channel,
  RemoteVmProvider,
  RpcPeer,
  type VmOptions,
  type VmRole,
} from "@dp-wasm/core";

import type { SandboxCgroup } from "./cgroup.ts";
import type { UserId } from "./confinement.ts";
import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";

const HEARTBEAT_MS = 5_000;

/** How to start a host process. */
export interface HostLaunch {
  /** Directories it may read. */
  readPaths: string[];
  inheritStderr: boolean;
  /** The user it runs as, if not the current one. */
  user: UserId | undefined;
  /** Largest message accepted from it; it is killed for a larger one. */
  maxMessageBytes: number;
  log: (message: string) => void;
}

/** What a host process keeps running besides the VM in use. */
export interface HostCapacity {
  /** VMs booted ahead of the next lease. */
  warm: number;
  /** A VM to boot as soon as the process starts, for its first lease. */
  prewarm?: { runtime: string; options: VmOptions } | undefined;
}

export class HostProcess {
  readonly role: VmRole;
  readonly capacity: HostCapacity;
  /** Resolves once the process is started and confined. */
  ready: Promise<void> = Promise.resolve();
  #provider: RemoteVmProvider | undefined;
  #child: ChildProcess | undefined;
  #channel: Channel | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  alive = true;

  constructor(role: VmRole, capacity: HostCapacity) {
    this.role = role;
    this.capacity = capacity;
  }

  /**
   * Whether the process was spawned: from then on, its exit (`start`'s
   * `onExit`) releases what was acquired for it.
   */
  get spawned(): boolean {
    return this.#child !== undefined;
  }

  get provider(): RemoteVmProvider {
    if (this.#provider === undefined) throw new Error("host process is not started");
    return this.#provider;
  }

  /**
   * Spawns the process, as `launch.user` if given, and resolves once it is
   * confined in `cgroup` (if any): it gets no work before. Calls `onExit`
   * when it exits.
   */
  async start(launch: HostLaunch, cgroup: SandboxCgroup | null, onExit: () => void): Promise<void> {
    const args = [
      "--permission",
      // VMs run in worker threads; the permission model applies there too.
      "--allow-worker",
      ...launch.readPaths.map((path) => `--allow-fs-read=${join(path, "*")}`),
      "--disallow-code-generation-from-strings",
      // Only to make itself the preferred OOM victim (see host-process.ts).
      "--allow-fs-write=/proc/self/oom_score_adj",
      "--no-warnings",
      ...conditionFlags(),
      fileURLForSibling("host-process"),
      JSON.stringify(this.capacity),
    ];
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        // The host process reads stdin and writes to the pipe at CHANNEL_FD (3).
        stdio: ["pipe", "ignore", launch.inheritStderr ? "inherit" : "ignore", "pipe"],
        env: {},
        ...(launch.user ?? {}),
      });
    } catch (error) {
      throw notStarted(error);
    }
    if (child.pid === undefined) {
      // It didn't start, and may never emit `exit`: the caller releases what
      // it acquired for it.
      const [error] = (await once(child, "error")) as [unknown];
      throw notStarted(error);
    }
    const input = child.stdio[CHANNEL_FD];
    if (!(input instanceof Readable) || child.stdin === null) {
      throw new Error("no channel to the host process");
    }
    this.#attach(
      child,
      streamChannel(input, child.stdin, {
        maxMessageBytes: launch.maxMessageBytes,
        onInvalid: (reason) => {
          launch.log(`killed a ${this.role} host process: ${reason}`);
          this.kill(`the host process was killed: ${reason}`);
        },
      }),
    );
    child.once("exit", onExit);
    if (cgroup !== null) await cgroup.add(child.pid);
  }

  #attach(child: ChildProcess, channel: Channel): void {
    this.#child = child;
    this.#channel = channel;
    // Failed signals are reported as errors; without a listener they would throw.
    child.on("error", () => undefined);
    const peer = new RpcPeer(channel);
    this.#provider = new RemoteVmProvider(peer);
    child.once("exit", () => {
      this.alive = false;
      clearInterval(this.#heartbeat);
      channel.close();
    });
    // The main thread of a host process never runs VM code, so it should
    // always answer; if it doesn't, the process is killed.
    this.#heartbeat = setInterval(() => {
      const timer = setTimeout(() => {
        this.kill("the host process stopped answering");
      }, HEARTBEAT_MS);
      peer.request("ping", null).then(
        () => {
          clearTimeout(timer);
        },
        () => {
          clearTimeout(timer);
        },
      );
    }, HEARTBEAT_MS);
    this.#heartbeat.unref();
  }

  /**
   * Stops the process: SIGKILL, and closing the channel, on which a host
   * process exits by itself. The latter matters for a coordinator that may
   * not signal processes of other users (no `CAP_KILL`, e.g. in a container
   * with all capabilities dropped); a hung host process can only be stopped
   * by the signal. Its VMs report `reason` as why they were lost.
   */
  kill(reason?: string): void {
    if (reason !== undefined) this.#provider?.lose(reason);
    this.alive = false;
    this.#child?.kill("SIGKILL");
    this.#channel?.close();
  }
}

function notStarted(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`the host process didn't start: ${message}`, { cause: error });
}

/** Path of a module next to this one, as source (`.ts`) or built (`.js`). */
function fileURLForSibling(name: string): string {
  const extension = import.meta.filename.endsWith(".ts") ? ".ts" : ".js";
  return join(import.meta.dirname, `${name}${extension}`);
}

/** `--conditions` flags of this process, so children resolve packages the same way. */
function conditionFlags(): string[] {
  const flags: string[] = [];
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--conditions=")) flags.push(arg);
    else if ((arg === "--conditions" || arg === "-C") && argv[i + 1] !== undefined) {
      flags.push(`--conditions=${argv[++i] ?? ""}`);
    }
  }
  return flags;
}

/** The nearest ancestor directory of this module that contains `node_modules`. */
export function installationRoot(): string {
  let dir = import.meta.dirname;
  for (;;) {
    if (existsSync(join(dir, "node_modules"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return import.meta.dirname;
    dir = parent;
  }
}
