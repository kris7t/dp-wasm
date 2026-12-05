import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  RemoteVmProvider,
  RpcClosedError,
  RpcPeer,
  type Vm,
  type VmOptions,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";

import { childProcessChannel } from "./ipc-channel.ts";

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
}

const HEARTBEAT_MS = 5_000;
const LEASE_ATTEMPTS = 2;

/**
 * Runs VMs in long-lived child processes under Node's permission model:
 * no filesystem writes, reads limited to code and runtime assets, no network,
 * no child processes, no addons, no eval. Student and grader VMs live in
 * separate processes, so a student crashing a process can't take a grader with it.
 */
export class ProcessPool implements VmProvider {
  readonly #options: Required<ProcessPoolOptions>;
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
    };
  }

  async lease(runtime: string, options: VmOptions): Promise<Vm> {
    // A host process may die between being picked and answering; try another.
    for (let attempt = 1; ; attempt++) {
      const host = await this.#acquire(options.role);
      try {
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
    const entry = fileURLForSibling("host-process");
    const args = [
      "--permission",
      // VMs run in worker threads; the permission model applies there too.
      "--allow-worker",
      ...this.#options.readPaths.map((path) => `--allow-fs-read=${join(path, "*")}`),
      "--disallow-code-generation-from-strings",
      "--no-warnings",
      ...conditionFlags(),
      entry,
      JSON.stringify({ warm: this.#options.warm }),
    ];
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "ignore", this.#options.inheritStderr ? "inherit" : "ignore", "ipc"],
      serialization: "advanced",
      env: {},
    });
    const host = new HostProcess(role, child);
    child.once("exit", () => {
      const group = this.#groups[role];
      group.splice(group.indexOf(host), 1);
      // Waiters may now spawn a replacement.
      for (const wake of this.#waiting[role].splice(0)) wake();
    });
    return host;
  }
}

class HostProcess {
  readonly role: VmRole;
  readonly provider: RemoteVmProvider;
  readonly #child: ChildProcess;
  readonly #peer: RpcPeer;
  readonly #heartbeat: ReturnType<typeof setInterval>;
  active = 0;
  leases = 0;
  retiring = false;
  alive = true;

  constructor(role: VmRole, child: ChildProcess) {
    this.role = role;
    this.#child = child;
    this.#peer = new RpcPeer(childProcessChannel(child));
    this.provider = new RemoteVmProvider(this.#peer);
    child.once("exit", () => {
      this.alive = false;
      clearInterval(this.#heartbeat);
    });
    // The main thread of a host process never runs VM code, so it should
    // always answer; if it doesn't, the process is killed.
    this.#heartbeat = setInterval(() => {
      const timer = setTimeout(() => {
        this.kill();
      }, HEARTBEAT_MS);
      this.#peer.request("ping", null).then(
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

  kill(): void {
    this.alive = false;
    this.#child.kill("SIGKILL");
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
