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
  HOST_EXITED,
  type ProcessScope,
  RemoteVmProvider,
  RpcPeer,
  type VmRole,
} from "@dp-wasm/core";

import type { SandboxCgroup } from "./cgroup.ts";
import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";
import { type Landlock, probeLandlock } from "./landlock.ts";
import { DISABLED_FEATURES } from "./sandbox-runtime.ts";
import type { UserId } from "./sandbox-users.ts";

const HEARTBEAT_MS = 5_000;
/**
 * Grader requests a host process may have the coordinator serve at once. A
 * grader makes them one at a time, unless it calls the student VM from
 * several processes, which the coordinator then queues.
 */
const MAX_GRADER_REQUESTS = 16;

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

/**
 * Where a host process gets its user and cgroup, and gives them back (see
 * `JobSandbox`).
 */
export interface HostSandbox {
  /** A user to run as, if switching; rejects if none is available. */
  user(role: VmRole): Promise<UserId | undefined>;
  /** Gives back a user, once nothing of its process can remain. */
  releaseUser(user: UserId): void;
  /** A cgroup to confine the process in, or `null` without confinement. */
  cgroup(role: VmRole): Promise<SandboxCgroup | null>;
  /** Kills what is left in a cgroup and removes it; resolves whether it is gone. */
  removeCgroup(cgroup: SandboxCgroup): Promise<boolean>;
}

/** How long a killed host process may take to exit before its cgroup is killed. */
const EXIT_WAIT_MS = 5_000;

/**
 * How a host's teardown ended: `complete` once nothing of its process can
 * remain and all it held is released; otherwise, why that can't be told
 * (its process may still run, and its user is kept).
 */
export type Teardown = { complete: true } | { complete: false; reason: string };

/**
 * One sandbox host process, and everything acquired for it: its user, its
 * cgroup, the process. Each is pushed onto a stack as soon as it is
 * acquired, so whatever ends the host (its exit, a failed start, a kill, the
 * pool closing) unwinds exactly what it holds, in reverse: the process is
 * stopped, then its cgroup emptied and removed, then its user given back,
 * once nothing of the process can remain: its cgroup is removed, or, if it
 * wasn't confined yet, it has exited (which may come after the teardown).
 * The teardown ends {@link Teardown complete} only if that is confirmed by
 * then: whatever waits for the host to be gone must check.
 */
export class HostProcess {
  readonly role: VmRole;
  /** The VMs it runs: a job's VMs of its role, or a single one. */
  readonly scope: ProcessScope;
  /** Resolves once the process is started and confined; rejects if it isn't. */
  ready: Promise<void> = Promise.resolve();
  /** Resolves once the teardown has run, with how it ended. */
  readonly torndown: Promise<Teardown>;
  alive = true;
  readonly #resources = new AsyncDisposableStack();
  /** What the teardown couldn't confirm is gone. */
  readonly #remaining: string[] = [];
  /** Settles when a start in progress does: teardown waits for it. */
  #started: Promise<void> = Promise.resolve();
  #resolveTorndown!: (teardown: Teardown) => void;
  #disposing = false;
  /**
   * How the process came to end, as the coordinator first recorded it:
   * stopped by it on purpose (`kill()` without a reason, or disposing of
   * it), or lost (killed with a reason, or exited by itself).
   */
  #ended: { stopped: true } | { lost: string } | undefined;
  #provider: RemoteVmProvider | undefined;
  #channel: Channel | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(role: VmRole, scope: ProcessScope) {
    this.role = role;
    this.scope = scope;
    this.torndown = new Promise((resolve) => {
      this.#resolveTorndown = resolve;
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
    const cgroup = await sandbox.cgroup(this.role);
    if (cgroup !== null) {
      this.#resources.defer(async () => {
        const removed = sandbox.removeCgroup(cgroup).catch(() => false);
        gone.push(removed);
        if (!(await removed)) this.#remaining.push("its cgroup couldn't be removed");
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
      const timedOut = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, EXIT_WAIT_MS);
      });
      const exitedInTime = await Promise.race([exited, timedOut]);
      clearTimeout(timer);
      if (!confined && !exitedInTime) {
        this.#remaining.push(`it didn't exit within ${String(EXIT_WAIT_MS)} ms`);
      }
    });
    child.once("exit", () => {
      this.#ended ??= { lost: HOST_EXITED };
      // Reported at once, not only when the channel closes: the job may be
      // releasing it already.
      if ("lost" in this.#ended) this.#provider?.lose(this.#ended.lost);
      void this.dispose();
    });

    const input = child.stdio[CHANNEL_FD];
    if (!(input instanceof Readable) || child.stdin === null) {
      throw new Error("no channel to the host process");
    }
    const invalid = (reason: string) => {
      launch.log(`killed a ${this.role} host process: ${reason}`);
      this.kill(`killed: ${reason}`);
    };
    this.#attach(
      streamChannel(input, child.stdin, {
        maxMessageBytes: launch.maxMessageBytes,
        // Messages to a host process are requests, which it reads at once,
        // and replies to its grader requests.
        maxQueuedBytes: 2 * launch.maxMessageBytes,
        onInvalid: invalid,
      }),
      invalid,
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
      // A signal must not start the inspector (Node refuses it under the
      // permission model, but that is incidental).
      "--disable-sigusr1",
      ...DISABLED_FEATURES,
      "--no-warnings",
      ...conditionFlags(),
      fileURLForSibling("host-process"),
    ];
    const helper = landlock?.helper;
    const useLandlock = landlock !== undefined && "abi" in landlock;
    let child: ChildProcess;
    try {
      child = spawn(
        helper ?? process.execPath,
        helper ? sandboxArgs(launch.readPaths, args, useLandlock) : args,
        {
          // The host process reads stdin and writes to the pipe at CHANNEL_FD (3).
          stdio: ["pipe", "ignore", launch.inheritStderr ? "inherit" : "ignore", "pipe"],
          // Not the coordinator's, which may hold assignments and submissions:
          // VM threads may read their working directory (see host-process.ts).
          cwd: import.meta.dirname,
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

  #attach(channel: Channel, invalid: (reason: string) => void): void {
    this.#channel = channel;
    // Only grader host processes may send requests: student VMs have nothing
    // to ask the coordinator.
    const grader = this.role === "grader";
    const peer = new RpcPeer(channel, {
      maxIncomingRequests: grader ? MAX_GRADER_REQUESTS : 0,
      onViolation: invalid,
    });
    this.#provider = new RemoteVmProvider(peer, {
      role: this.role,
      graderRequests: grader,
      // A process for a single VM is gone before the next VM loads what it compiled.
      exportArtifacts: this.scope === "vm",
    });
    // The main thread of a host process never runs VM code, so it should
    // always answer; if it doesn't, the process is killed.
    this.#heartbeat = setInterval(() => {
      const timer = setTimeout(() => {
        this.kill("stopped answering");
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
    this.#ended ??= reason === undefined ? { stopped: true } : { lost: reason };
    if (reason !== undefined) this.#provider?.lose(reason);
    void this.dispose();
  }

  /**
   * Releases everything acquired for the host, once; resolves with how that
   * ended (see {@link torndown}). A start in progress stops at its next step
   * (the host is no longer alive) and is waited for, so that nothing it
   * acquires is missed.
   */
  dispose(): Promise<Teardown> {
    this.#ended ??= { stopped: true };
    if (!this.#disposing) {
      this.#disposing = true;
      this.alive = false;
      clearInterval(this.#heartbeat);
      // Said before the channel closes: its closing then tells nothing new.
      if ("stopped" in this.#ended) this.#provider?.stop();
      this.#channel?.close();
      void this.#started
        .then(() => this.#resources.disposeAsync())
        .then(
          (): Teardown =>
            this.#remaining.length === 0
              ? { complete: true }
              : { complete: false, reason: this.#remaining.join("; ") },
          (error: unknown): Teardown => ({
            complete: false,
            reason: `its teardown failed: ${error instanceof Error ? error.message : String(error)}`,
          }),
        )
        .then(this.#resolveTorndown);
    }
    return this.torndown;
  }
}

function stopped(): Error {
  return new Error("the host process was stopped before it started");
}

function notStarted(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`the host process didn't start: ${message}`, { cause: error });
}

/** Checks that Node starts through the helper before launching hosts. */
export async function checkHostLandlock(readPaths: string[]): Promise<Landlock> {
  const landlock = await probeLandlock();
  if (landlock.helper !== undefined) {
    await promisify(execFile)(
      landlock.helper,
      sandboxArgs(readPaths, ["--eval", ""], "abi" in landlock),
      { env: {}, timeout: 10_000 },
    );
  }
  return landlock;
}

function sandboxArgs(readPaths: string[], nodeArgs: string[], useLandlock: boolean): string[] {
  return [
    "sandbox-exec",
    ...(useLandlock ? readPaths.flatMap((path) => ["--read", path]) : ["--no-landlock"]),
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
