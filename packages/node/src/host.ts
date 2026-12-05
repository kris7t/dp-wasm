/**
 * The coordinator's side of one sandbox host process (see `host-process.ts`
 * for the process itself): spawning it under Node's permission model,
 * supervising it with heartbeats, and stopping it.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import {
  type Channel,
  RemoteVmProvider,
  RpcPeer,
  type VmOptions,
  type VmRole,
} from "@dp-wasm/core";

import type { SandboxCgroup } from "./cgroup.ts";
import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";
import { type Landlock, probeLandlock } from "./landlock.ts";
import type { UserId } from "./sandbox-users.ts";

const HEARTBEAT_MS = 5_000;

/** How to start a host process. */
export interface HostLaunch {
  /** Directories it may read. */
  readPaths: string[];
  landlock?: Promise<Landlock>;
  inheritStderr: boolean;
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

/**
 * Where a host process gets its user and cgroup, and gives them back (see
 * `Confiner`).
 */
export interface HostSandbox {
  /** A user to run as, if switching; rejects if none is available. */
  user(role: VmRole): Promise<UserId | undefined>;
  /** Gives back a user, once nothing of its process can remain. */
  releaseUser(user: UserId): void;
  /** A cgroup to confine the process in, or `null` without confinement. */
  cgroup(role: VmRole, capacity: HostCapacity): Promise<SandboxCgroup | null>;
  /** Kills what is left in a cgroup and removes it; resolves whether it is gone. */
  removeCgroup(cgroup: SandboxCgroup): Promise<boolean>;
}

/** How long a killed host process may take to exit before its cgroup is killed. */
const EXIT_WAIT_MS = 5_000;

/**
 * One sandbox host process, and everything acquired for it: its user, its
 * cgroup, the process. Each is pushed onto a stack as soon as it is
 * acquired, so whatever ends the host (its exit, a failed start, a kill, the
 * pool closing) unwinds exactly what it holds, in reverse: the process is
 * stopped, then its cgroup emptied and removed, then its user given back,
 * once nothing of the process can remain: its cgroup is removed, or, if it
 * wasn't confined yet, it has exited (which may come after the teardown).
 */
export class HostProcess {
  readonly role: VmRole;
  readonly capacity: HostCapacity;
  /** Resolves once the process is started and confined; rejects if it isn't. */
  ready: Promise<void> = Promise.resolve();
  /** Resolves once everything acquired for the host is released. */
  readonly disposed: Promise<void>;
  alive = true;
  readonly #resources = new AsyncDisposableStack();
  /** Settles when a start in progress does: teardown waits for it. */
  #started: Promise<void> = Promise.resolve();
  #resolveDisposed!: () => void;
  #disposing = false;
  #provider: RemoteVmProvider | undefined;
  #channel: Channel | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(role: VmRole, capacity: HostCapacity) {
    this.role = role;
    this.capacity = capacity;
    this.disposed = new Promise((resolve) => {
      this.#resolveDisposed = resolve;
    });
  }

  get provider(): RemoteVmProvider {
    if (this.#provider === undefined) throw new Error("host process is not started");
    return this.#provider;
  }

  /**
   * Acquires a user and a cgroup from `sandbox`, spawns the process under
   * Node's permission model, and resolves once it is confined: it gets no
   * work before. If anything fails, the host is disposed of.
   */
  async start(launch: HostLaunch, sandbox: HostSandbox): Promise<void> {
    // Set first: the start may be stopped before its first step completes.
    let settle!: () => void;
    this.#started = new Promise((resolve) => {
      settle = resolve;
    });
    const starting = this.#start(launch, sandbox);
    starting.then(settle, settle);
    try {
      await starting;
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async #start(launch: HostLaunch, sandbox: HostSandbox): Promise<void> {
    const landlock = await launch.landlock;
    if (this.#stopping()) throw stopped();
    // Whether each thing that could still run as the user is gone, once it
    // is: the user is given back only when all of it is.
    const gone: Promise<boolean>[] = [];
    const user = await sandbox.user(this.role);
    if (user !== undefined) {
      this.#resources.defer(() => {
        void Promise.all(gone).then((all) => {
          if (all.every(Boolean)) sandbox.releaseUser(user);
        });
      });
    }
    if (this.#stopping()) throw stopped();
    const cgroup = await sandbox.cgroup(this.role, this.capacity);
    if (cgroup !== null) {
      this.#resources.defer(async () => {
        const removed = sandbox.removeCgroup(cgroup);
        gone.push(removed);
        await removed;
      });
    }
    // Killed meanwhile, e.g. because its job ended.
    if (this.#stopping()) throw stopped();

    const child = this.#spawn(launch, user, landlock);
    if (child.pid === undefined) {
      const [error] = (await once(child, "error")) as [unknown];
      throw notStarted(error);
    }
    const exited = new Promise<boolean>((resolve) => {
      child.once("exit", () => {
        resolve(true);
      });
    });
    let confined = false;
    this.#resources.defer(async () => {
      child.kill("SIGKILL");
      // Once confined, the process is gone when its cgroup is removed (which
      // kills it); until then, only its exit shows it, whenever that comes.
      if (!confined) gone.push(exited);
      // Without CAP_KILL, the signal may not reach another user's process,
      // which exits once its channel closes; failing that, killing its
      // cgroup stops it.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, EXIT_WAIT_MS);
      });
      await Promise.race([exited, timedOut]);
      clearTimeout(timer);
    });
    child.once("exit", () => void this.dispose());

    const input = child.stdio[CHANNEL_FD];
    if (!(input instanceof Readable) || child.stdin === null) {
      throw new Error("no channel to the host process");
    }
    this.#attach(
      streamChannel(input, child.stdin, {
        maxMessageBytes: launch.maxMessageBytes,
        onInvalid: (reason) => {
          launch.log(`killed a ${this.role} host process: ${reason}`);
          this.kill(`the host process was killed: ${reason}`);
        },
      }),
    );
    if (cgroup !== null) {
      await cgroup.add(child.pid);
      confined = true;
    }
  }

  /** Whether the host is being disposed of (not narrowed across awaits, unlike `alive`). */
  #stopping(): boolean {
    return !this.alive;
  }

  #spawn(
    launch: HostLaunch,
    user: UserId | undefined,
    landlock: Landlock | undefined,
  ): ChildProcess {
    const args = [
      "--permission",
      // VMs run in worker threads; the permission model applies there too.
      "--allow-worker",
      ...launch.readPaths.map((path) => `--allow-fs-read=${join(path, "*")}`),
      "--disallow-code-generation-from-strings",
      "--no-warnings",
      ...conditionFlags(),
      fileURLForSibling("host-process"),
      JSON.stringify(this.capacity),
    ];
    const helper = landlock?.helper;
    const mode = landlock !== undefined && "unavailable" in landlock ? "--no-landlock" : undefined;
    let child: ChildProcess;
    try {
      child = spawn(
        helper ?? process.execPath,
        helper ? sandboxArgs(launch.readPaths, args, mode) : args,
        {
          // The host process reads stdin and writes to the pipe at CHANNEL_FD (3).
          stdio: ["pipe", "ignore", launch.inheritStderr ? "inherit" : "ignore", "pipe"],
          env: {},
          ...(user ?? {}),
        },
      );
    } catch (error) {
      throw notStarted(error);
    }
    // Failed signals are reported as errors; without a listener they would throw.
    child.on("error", () => undefined);
    return child;
  }

  #attach(channel: Channel): void {
    this.#channel = channel;
    const peer = new RpcPeer(channel);
    this.#provider = new RemoteVmProvider(peer);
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
   * Stops the process and releases everything acquired for it (see the
   * class); its VMs report `reason` as why they were lost. Closing the
   * channel matters for a coordinator that may not signal processes of other
   * users (no `CAP_KILL`, e.g. in a container with all capabilities
   * dropped): a host process exits by itself when it closes.
   */
  kill(reason?: string): void {
    if (reason !== undefined) this.#provider?.lose(reason);
    void this.dispose();
  }

  /**
   * Releases everything acquired for the host, once; resolves when done. A
   * start in progress stops at its next step (the host is no longer alive)
   * and is waited for, so that nothing it acquires is missed.
   */
  dispose(): Promise<void> {
    if (!this.#disposing) {
      this.#disposing = true;
      this.alive = false;
      clearInterval(this.#heartbeat);
      this.#channel?.close();
      void this.#started
        .then(() => this.#resources.disposeAsync())
        .then(
          () => {
            this.#resolveDisposed();
          },
          () => {
            this.#resolveDisposed();
          },
        );
    }
    return this.disposed;
  }
}

function stopped(): Error {
  return new Error("the host process was stopped before it started");
}

function notStarted(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`the host process didn't start: ${message}`, { cause: error });
}

/** Checks that Node starts under the policy before launching hosts. */
export async function checkHostLandlock(readPaths: string[]): Promise<Landlock> {
  const landlock = await probeLandlock();
  if ("abi" in landlock) {
    await promisify(execFile)(landlock.helper, sandboxArgs(readPaths, ["--eval", ""]), {
      env: {},
      timeout: 10_000,
    });
  }
  return landlock;
}

function sandboxArgs(readPaths: string[], nodeArgs: string[], mode?: "--no-landlock"): string[] {
  return [
    "sandbox-exec",
    ...(mode === undefined ? [] : [mode]),
    ...(mode === "--no-landlock" ? [] : readPaths.flatMap((path) => ["--read", path])),
    "--",
    process.execPath,
    ...nodeArgs,
  ];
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

export function defaultHostReadPaths(): string[] {
  const root = installationRoot();
  const packages = join(root, "packages");
  return [existsSync(packages) ? packages : import.meta.dirname, join(root, "node_modules")].filter(
    (path) => existsSync(path),
  );
}
