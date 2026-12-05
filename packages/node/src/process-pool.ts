import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import { CgroupDelegation, type CgroupLimits, type SandboxCgroup } from "./cgroup.ts";
import {
  type Channel,
  maxMessageBytes,
  RemoteVmProvider,
  RpcClosedError,
  RpcPeer,
  type Vm,
  type VmOptions,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";
import { DEFAULT_LIMITS } from "@dp-wasm/protocol";

import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";

export interface ProcessPoolOptions {
  /** Host processes for student VMs (untrusted code). Default 1. */
  studentProcesses?: number;
  /** Host processes for grader VMs. Default 1. */
  graderProcesses?: number;
  /** VMs that may be leased at the same time from one process. Default 2. */
  slotsPerProcess?: number;
  /** Booted VMs kept ready in each process. Default 1. */
  warm?: number;
  /** Leases after which a process is replaced once idle. Default 200. */
  recycleAfter?: number;
  /**
   * Directories host processes may read (code and runtime assets). Defaults
   * to the directory that contains this installation's `node_modules`.
   */
  readPaths?: string[];
  /** Pass host processes' stderr through (for debugging). */
  inheritStderr?: boolean;
  /**
   * Confinement of host processes in cgroups: `auto` uses a delegated cgroup
   * v2 subtree when available, `cgroup` requires one, `none` disables
   * confinement. Defaults to the `DP_WASM_CONFINE` environment variable, then `auto`.
   */
  confine?: ConfineMode;
  /** Maximum Wasm memory of one VM, per role; sizes the cgroup memory limits. */
  vmMemoryBytes?: Record<VmRole, number>;
  /** Memory a VM needs besides its Wasm memory (V8, threads, runtime files). Default 320 MiB. */
  vmOverheadBytes?: number;
  /**
   * Users the host processes run as, one per role, so that a student
   * escaping the sandbox can't signal or trace grader processes: `auto`
   * switches to `nobody` (65534) for students and 65533 for graders when
   * running as root with `CAP_SETUID` and `CAP_SETGID`, and keeps the current
   * user otherwise; `required` is like `auto` but fails unless it can switch.
   * Defaults to the `DP_WASM_SANDBOX_USER` environment variable, then `auto`.
   */
  user?: SandboxUser;
  /**
   * Largest message accepted from a host process; a host process sending a
   * larger one is killed before the message is read. Defaults to what a host
   * process keeping to the default limits may send (see `maxMessageBytes`).
   */
  maxMessageBytes?: number;
  /** Receives notable events, such as a host process being OOM-killed. */
  log?: (message: string) => void;
}

export type ConfineMode = "auto" | "cgroup" | "none";
export interface UserId {
  uid: number;
  gid: number;
}
export type SandboxUsers = Record<VmRole, UserId>;
export type SandboxUser = "auto" | "required" | "none" | SandboxUsers;

/** Parses a `--confine` value or `DP_WASM_CONFINE`. */
export function parseConfineMode(value: string): ConfineMode | undefined {
  return value === "auto" || value === "cgroup" || value === "none" ? value : undefined;
}

/**
 * Parses a `--sandbox-user` value or `DP_WASM_SANDBOX_USER`: `auto`,
 * `required`, `none`, or the students' and the graders' users as
 * `<uid>[:<gid>],<uid>[:<gid>]`, which must differ.
 */
export function parseSandboxUser(value: string): SandboxUser | undefined {
  if (value === "auto" || value === "required" || value === "none") return value;
  const [student, grader, ...rest] = value.split(",").map(parseUserId);
  if (student === undefined || grader === undefined || rest.length > 0) return undefined;
  if (student.uid === grader.uid) return undefined;
  return { student, grader };
}

function parseUserId(value: string): UserId | undefined {
  const match = /^(\d+)(?::(\d+))?$/.exec(value.trim());
  if (match === null) return undefined;
  const uid = Number(match[1]);
  return { uid, gid: match[2] === undefined ? uid : Number(match[2]) };
}

function fromEnvironment<T>(name: string, parse: (value: string) => T | undefined): T | undefined {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  const parsed = parse(value);
  if (parsed === undefined) throw new Error(`invalid ${name}: ${value}`);
  return parsed;
}

/** How host processes are confined, as determined by {@link ProcessPool.confinement}. */
export interface Confinement {
  /** The delegated cgroup, or why there is none. */
  cgroup: { root: string } | { unavailable: string };
  /** The users host processes run as, per role, if switched. */
  users: SandboxUsers | null;
}

const HEARTBEAT_MS = 5_000;
const LEASE_ATTEMPTS = 2;
const MiB = 1024 * 1024;
const BASE_MEMORY = 128 * MiB;
/** Default users: `nobody` for students, the id below it for graders. */
const DEFAULT_USERS: SandboxUsers = {
  student: { uid: 65534, gid: 65534 },
  grader: { uid: 65533, gid: 65533 },
};
const CAP_SETGID = 6n;
const CAP_SETUID = 7n;

/**
 * Runs VMs in long-lived child processes under Node's permission model:
 * no filesystem writes, reads limited to code and runtime assets, no network,
 * no child processes, no addons, no eval. Student and grader VMs live in
 * separate processes, so a student crashing a process can't take a grader with it.
 */
export class ProcessPool implements VmProvider {
  readonly #options: Required<Omit<ProcessPoolOptions, "user">>;
  readonly #users: SandboxUsers | null;
  readonly #delegation: Promise<CgroupDelegation | { unavailable: string }>;
  readonly #groups: Record<VmRole, HostProcess[]> = { student: [], grader: [] };
  readonly #waiting: Record<VmRole, (() => void)[]> = { student: [], grader: [] };
  #closed = false;

  constructor(options: ProcessPoolOptions = {}) {
    this.#options = {
      studentProcesses: options.studentProcesses ?? 1,
      graderProcesses: options.graderProcesses ?? 1,
      slotsPerProcess: options.slotsPerProcess ?? 2,
      warm: options.warm ?? 1,
      recycleAfter: options.recycleAfter ?? 200,
      readPaths: options.readPaths ?? [installationRoot()],
      inheritStderr: options.inheritStderr ?? false,
      confine: options.confine ?? fromEnvironment("DP_WASM_CONFINE", parseConfineMode) ?? "auto",
      vmMemoryBytes: options.vmMemoryBytes ?? { student: 256 * MiB, grader: 512 * MiB },
      vmOverheadBytes: options.vmOverheadBytes ?? 320 * MiB,
      maxMessageBytes: options.maxMessageBytes ?? maxMessageBytes(DEFAULT_LIMITS),
      log: options.log ?? (() => undefined),
    };
    this.#users = resolveUsers(
      options.user ?? fromEnvironment("DP_WASM_SANDBOX_USER", parseSandboxUser) ?? "auto",
    );
    this.#delegation =
      this.#options.confine === "none"
        ? Promise.resolve({ unavailable: "disabled" })
        : CgroupDelegation.acquire().then((result) =>
            result.ok ? result.delegation : { unavailable: result.reason },
          );
  }

  /**
   * How host processes will be confined. Rejects if `confine: "cgroup"` was
   * requested but no delegated cgroup is available.
   */
  async confinement(): Promise<Confinement> {
    const delegation = await this.#delegation;
    if (!(delegation instanceof CgroupDelegation)) {
      if (this.#options.confine === "cgroup") {
        throw new Error(`cgroup confinement is not available: ${delegation.unavailable}`);
      }
      return { cgroup: delegation, users: this.#users };
    }
    return { cgroup: { root: delegation.root }, users: this.#users };
  }

  async lease(runtime: string, options: VmOptions): Promise<Vm> {
    // A host process may die between being picked and answering; try another.
    for (let attempt = 1; ; attempt++) {
      const host = await this.#acquire(options.role);
      try {
        await host.ready;
        const vm = await host.provider.lease(runtime, options);
        void vm.exited.then(() => {
          this.#release(host);
        });
        return vm;
      } catch (error) {
        this.#release(host);
        if (!(error instanceof RpcClosedError) || attempt >= LEASE_ATTEMPTS) throw error;
      }
    }
  }

  /** Stops all host processes. */
  close(): Promise<void> {
    this.#closed = true;
    for (const host of [...this.#groups.student, ...this.#groups.grader]) host.kill();
    for (const waiters of Object.values(this.#waiting))
      for (const wake of waiters.splice(0)) wake();
    return Promise.resolve();
  }

  async #acquire(role: VmRole): Promise<HostProcess> {
    const { slotsPerProcess } = this.#options;
    const limit =
      role === "student" ? this.#options.studentProcesses : this.#options.graderProcesses;
    for (;;) {
      if (this.#closed) throw new Error("process pool is closed");
      const group = this.#groups[role];
      const free = group.find((h) => h.alive && !h.retiring && h.active < slotsPerProcess);
      if (free !== undefined) {
        free.active++;
        free.leases++;
        if (free.leases >= this.#options.recycleAfter) free.retiring = true;
        return free;
      }
      if (group.filter((h) => h.alive && !h.retiring).length < limit) {
        group.push(this.#spawn(role));
        continue;
      }
      await new Promise<void>((resolve) => this.#waiting[role].push(resolve));
    }
  }

  #release(host: HostProcess): void {
    host.active--;
    if (host.retiring && host.active === 0) host.kill();
    this.#waiting[host.role].shift()?.();
  }

  #spawn(role: VmRole): HostProcess {
    const host = new HostProcess(role);
    host.ready = this.#start(host).catch((error: unknown) => {
      host.kill();
      this.#remove(host);
      throw error;
    });
    return host;
  }

  #remove(host: HostProcess): void {
    const group = this.#groups[host.role];
    const index = group.indexOf(host);
    if (index >= 0) group.splice(index, 1);
    // Waiters may now spawn a replacement.
    for (const wake of this.#waiting[host.role].splice(0)) wake();
  }

  async #start(host: HostProcess): Promise<void> {
    const cgroup = await this.#cgroup(host.role);
    const entry = fileURLForSibling("host-process");
    const args = [
      "--permission",
      // VMs run in worker threads; the permission model applies there too.
      "--allow-worker",
      ...this.#options.readPaths.map((path) => `--allow-fs-read=${join(path, "*")}`),
      "--disallow-code-generation-from-strings",
      // Only to make itself the preferred OOM victim (see host-process.ts).
      "--allow-fs-write=/proc/self/oom_score_adj",
      "--no-warnings",
      ...conditionFlags(),
      entry,
      JSON.stringify({ warm: this.#options.warm }),
    ];
    const child = spawn(process.execPath, args, {
      // The host process reads stdin and writes to the pipe at CHANNEL_FD (3).
      stdio: ["pipe", "ignore", this.#options.inheritStderr ? "inherit" : "ignore", "pipe"],
      env: {},
      ...(this.#users?.[host.role] ?? {}),
    });
    const input = child.stdio[CHANNEL_FD];
    if (!(input instanceof Readable) || child.stdin === null) {
      throw new Error("no channel to the host process");
    }
    host.attach(
      child,
      streamChannel(input, child.stdin, {
        maxMessageBytes: this.#options.maxMessageBytes,
        onInvalid: (reason) => {
          this.#options.log(`killed a ${host.role} host process: ${reason}`);
          host.kill();
        },
      }),
    );
    child.once("exit", () => {
      this.#remove(host);
      if (cgroup !== null) void this.#cleanUp(cgroup);
    });
    // The process only gets work once it is confined: leases wait for `ready`.
    if (child.pid !== undefined) {
      if (cgroup !== null) await cgroup.add(child.pid);
    }
  }

  async #cgroup(role: VmRole): Promise<SandboxCgroup | null> {
    const delegation = await this.#delegation;
    if (!(delegation instanceof CgroupDelegation)) {
      if (this.#options.confine === "cgroup") {
        throw new Error(`cgroup confinement is not available: ${delegation.unavailable}`);
      }
      return null;
    }
    return delegation.create(this.#limits(role));
  }

  /**
   * A disposed VM frees its memory only once its threads have terminated,
   * while its slot is already reused; so each slot may briefly hold two full
   * VMs (one shutting down), next to the warm ones.
   */
  #limits(role: VmRole): CgroupLimits {
    const { slotsPerProcess: slots, warm, vmOverheadBytes } = this.#options;
    const vms = 2 * slots + warm;
    return {
      memoryBytes: vms * (this.#options.vmMemoryBytes[role] + vmOverheadBytes) + BASE_MEMORY,
      // Threads count as well: about a dozen per VM.
      pids: 64 + 16 * vms,
      // Graders keep running smoothly when students saturate the CPUs.
      cpuWeight: role === "grader" ? 200 : 100,
    };
  }

  async #cleanUp(cgroup: SandboxCgroup): Promise<void> {
    if (await cgroup.oomKilled()) {
      this.#options.log(`a host process ran out of memory and was killed (${cgroup.path})`);
    }
    await cgroup.remove();
  }
}

function resolveUsers(user: SandboxUser): SandboxUsers | null {
  switch (user) {
    case "none":
      return null;
    case "auto":
      return canSwitchUser() ? DEFAULT_USERS : null;
    case "required":
      if (!canSwitchUser()) {
        throw new Error(
          "switching the sandbox user requires running as root with CAP_SETUID and CAP_SETGID",
        );
      }
      return DEFAULT_USERS;
    default:
      return user;
  }
}

/**
 * Whether this process may start processes as another user: it must be root
 * with `CAP_SETUID` and `CAP_SETGID`, which a container may have dropped.
 */
function canSwitchUser(): boolean {
  if (process.getuid?.() !== 0) return false;
  if (process.platform !== "linux") return true;
  const status = readFileSync("/proc/self/status", "utf8");
  const effective = /^CapEff:\s*([0-9a-f]+)$/m.exec(status)?.[1];
  if (effective === undefined) return true;
  const capabilities = BigInt(`0x${effective}`);
  return [CAP_SETGID, CAP_SETUID].every((bit) => ((capabilities >> bit) & 1n) === 1n);
}

class HostProcess {
  readonly role: VmRole;
  /** Resolves once the process is started and confined. */
  ready: Promise<void> = Promise.resolve();
  #provider: RemoteVmProvider | undefined;
  #child: ChildProcess | undefined;
  #channel: Channel | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  active = 0;
  leases = 0;
  retiring = false;
  alive = true;

  constructor(role: VmRole) {
    this.role = role;
  }

  get provider(): RemoteVmProvider {
    if (this.#provider === undefined) throw new Error("host process is not started");
    return this.#provider;
  }

  attach(child: ChildProcess, channel: Channel): void {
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
        this.kill();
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
   * Stops the process: SIGKILL, and closing the channel, on which a
   * host process exits by itself. The latter matters for a coordinator that
   * may not signal processes of other users (no `CAP_KILL`, e.g. in a
   * container with all capabilities dropped); a hung host process can only
   * be stopped by the signal.
   */
  kill(): void {
    this.alive = false;
    this.#child?.kill("SIGKILL");
    this.#channel?.close();
  }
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
function installationRoot(): string {
  let dir = import.meta.dirname;
  for (;;) {
    if (existsSync(join(dir, "node_modules"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return import.meta.dirname;
    dir = parent;
  }
}
