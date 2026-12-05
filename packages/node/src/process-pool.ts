/**
 * Sandbox host processes for jobs: each job gets a student and a grader host
 * process of its own, started ahead of time where possible and killed when
 * the job ends.
 */
import { resolve } from "node:path";

import {
  abortable,
  HostLostError,
  maxMessageBytes,
  type Vm,
  type VmOptions,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";
import { DEFAULT_LIMITS } from "@dp-wasm/protocol";

import {
  type ConfineMode,
  type Confinement,
  Confiner,
  fromEnvironment,
  parseConfineMode,
} from "./confinement.ts";
import { parseSandboxUser, type SandboxUser } from "./sandbox-users.ts";
import { checkHostLandlock, defaultHostReadPaths, type HostCapacity, HostProcess } from "./host.ts";
import type { Landlock } from "./landlock.ts";

export interface ProcessPoolOptions {
  /**
   * Jobs that may have host processes at the same time; a job waits for its
   * processes beyond that. Default 1.
   */
  jobs?: number;
  /** Host processes per role started ahead of the jobs that will get them. Default 1. */
  prestart?: number;
  /**
   * VMs a host process boots ahead of its next lease, per role. Default 1:
   * each test gets a fresh student VM and a fresh grader VM, and the next
   * test's boot while a test runs.
   */
  warm?: Record<VmRole, number>;
  /**
   * What a job's first VM of each role will be: a host process boots one as
   * soon as it starts, so that pre-started processes have one ready.
   */
  prewarm?: { runtime: string; options: Record<VmRole, VmOptions> };
  /**
   * Directories host processes may read (code and runtime assets). Defaults
   * to this installation's packages and `node_modules`.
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
   * Users the host processes run as, so that a submission escaping the
   * sandbox can't signal or trace other submissions' or graders' processes:
   * `auto` gives each host process a user of its own (uid and gid from
   * `DEFAULT_UID_RANGE`) when running as root with `CAP_SETUID` and
   * `CAP_SETGID`, and keeps the current user otherwise; `required` is like
   * `auto` but fails unless it can switch. A range gives each process its own
   * uid from it; fixed users give one per role. Defaults to the
   * `DP_WASM_SANDBOX_USER` environment variable, then `auto`.
   */
  user?: SandboxUser;
  /**
   * Largest message accepted from a host process; a host process sending a
   * larger one is killed before the message is read. Defaults to what a host
   * process keeping to the default limits may send (see `maxMessageBytes`).
   */
  maxMessageBytes?: number;
  /**
   * How long a host process may take to start and hand out a VM before it
   * counts as lost (`HostLostError`) and is killed. Waiting for a job's turn
   * doesn't count. Default 60 s; a VM boots in well under a second.
   */
  leaseTimeoutMs?: number;
  /** Receives notable events, such as a host process being OOM-killed. */
  log?: (message: string) => void;
}

const MiB = 1024 * 1024;

/**
 * Runs VMs in child processes under Node's permission model: no filesystem
 * writes, reads limited to code and runtime
 * assets, no network (denied since Node 25; host processes refuse to run
 * otherwise; see `sandbox-runtime.ts`), no child processes, no addons, no
 * eval.
 *
 * A host process serves one job ({@link forJob}): student VMs for its
 * compilation and tests, which load the compiled submission without it ever
 * leaving the process, or its grader VMs. So whatever a submission does to
 * its host process, or a reply does to a grader's, affects that job only.
 */
export class ProcessPool implements VmProvider {
  readonly #options: Required<Omit<ProcessPoolOptions, "user" | "prewarm">> &
    Pick<ProcessPoolOptions, "prewarm">;
  readonly #confiner: Confiner;
  #landlock?: Promise<Landlock>;
  /** Started host processes not yet given to a job. */
  readonly #idle: Record<VmRole, HostProcess[]> = { student: [], grader: [] };
  /** Host processes of jobs. */
  readonly #assigned: Record<VmRole, Set<HostProcess>> = { student: new Set(), grader: new Set() };
  readonly #waiting: Record<VmRole, (() => void)[]> = { student: [], grader: [] };
  #closed = false;

  constructor(options: ProcessPoolOptions = {}) {
    this.#options = {
      jobs: options.jobs ?? 1,
      prestart: options.prestart ?? 1,
      warm: options.warm ?? { student: 1, grader: 1 },
      ...(options.prewarm === undefined ? {} : { prewarm: options.prewarm }),
      readPaths: options.readPaths?.map((path) => resolve(path)) ?? defaultHostReadPaths(),
      inheritStderr: options.inheritStderr ?? false,
      confine: options.confine ?? fromEnvironment("DP_WASM_CONFINE", parseConfineMode) ?? "auto",
      vmMemoryBytes: options.vmMemoryBytes ?? { student: 256 * MiB, grader: 512 * MiB },
      vmOverheadBytes: options.vmOverheadBytes ?? 320 * MiB,
      maxMessageBytes: options.maxMessageBytes ?? maxMessageBytes(DEFAULT_LIMITS),
      leaseTimeoutMs: options.leaseTimeoutMs ?? 60_000,
      log: options.log ?? (() => undefined),
    };
    this.#confiner = new Confiner({
      ...this.#options,
      user: options.user ?? fromEnvironment("DP_WASM_SANDBOX_USER", parseSandboxUser) ?? "auto",
    });
  }

  /**
   * How host processes will be confined. Rejects if a required layer is unavailable.
   */
  async confinement(): Promise<Confinement> {
    const confinement = await this.#confiner.confinement();
    return { ...confinement, landlock: await this.#filesystemConfinement() };
  }

  #filesystemConfinement(): Promise<Landlock> {
    return (this.#landlock ??= checkHostLandlock(this.#options.readPaths));
  }

  /**
   * VMs for one job, from host processes of its own (one per role, assigned
   * on its first lease of that role). Closing it kills them.
   */
  forJob(): VmProvider {
    const hosts = new Map<VmRole, HostProcess>();
    let closed = false;
    // Not narrowed by TypeScript across awaits, unlike reading `closed` directly.
    const isClosed = () => closed;
    return {
      lease: async (runtime, options, signal) => {
        if (closed) throw new Error("the job's VMs are closed");
        let host = hosts.get(options.role);
        if (host === undefined) {
          host = await this.#assign(options.role, signal);
          if (isClosed()) {
            host.kill();
            throw new Error("the job's VMs are closed");
          }
          hosts.set(options.role, host);
        }
        return this.#leaseFrom(host, runtime, options, signal);
      },
      close: () => {
        closed = true;
        for (const host of hosts.values()) host.kill();
        return Promise.resolve();
      },
    };
  }

  /** A VM from a host process of its own, which is killed when the VM exits. */
  async lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    const job = this.forJob();
    try {
      const vm = await job.lease(runtime, options, signal);
      void vm.exited.then(() => job.close());
      return vm;
    } catch (error) {
      await job.close();
      throw error;
    }
  }

  /** Stops all host processes; resolves once all they held is released. */
  async close(): Promise<void> {
    this.#closed = true;
    const hosts: HostProcess[] = [];
    for (const role of ["student", "grader"] as const) {
      hosts.push(...this.#idle[role], ...this.#assigned[role]);
      for (const wake of this.#waiting[role].splice(0)) wake();
    }
    await Promise.all(hosts.map((host) => host.dispose()));
  }

  /**
   * A host process for a job: a pre-started one if there is one, else a new
   * one, once fewer than `jobs` jobs have one. Waiting is bounded by `signal`
   * only: a busy pool is not a lost host.
   */
  async #assign(role: VmRole, signal: AbortSignal | undefined): Promise<HostProcess> {
    for (;;) {
      if (this.#closed) throw new Error("process pool is closed");
      if (this.#assigned[role].size < this.#options.jobs) {
        const host = this.#takeIdle(role) ?? this.#spawn(role);
        this.#assigned[role].add(host);
        this.#prestart(role);
        return host;
      }
      await this.#wait(role, signal);
    }
  }

  #takeIdle(role: VmRole): HostProcess | undefined {
    for (let host = this.#idle[role].shift(); host !== undefined; host = this.#idle[role].shift()) {
      if (host.alive) return host;
    }
    return undefined;
  }

  /**
   * Starts processes for the next jobs. Only on demand, so that a process
   * that can't start (e.g. without the confinement it requires) isn't
   * restarted in a loop.
   */
  #prestart(role: VmRole): void {
    const { jobs, prestart } = this.#options;
    const idle = this.#idle[role];
    while (
      !this.#closed &&
      idle.length < prestart &&
      this.#assigned[role].size + idle.length < jobs + prestart
    ) {
      const host = this.#spawn(role);
      // A failed start is reported to the job that gets the process.
      host.ready.catch(() => undefined);
      idle.push(host);
    }
  }

  /** Waits until a job gives up its host process of `role`. */
  #wait(role: VmRole, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiters = this.#waiting[role];
      const onAbort = () => {
        const index = waiters.indexOf(wake);
        if (index >= 0) waiters.splice(index, 1);
        reject(signal?.reason as Error);
      };
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.push(wake);
    });
  }

  #spawn(role: VmRole): HostProcess {
    const prewarm = this.#options.prewarm;
    const capacity: HostCapacity = {
      warm: this.#options.warm[role],
      ...(prewarm === undefined
        ? {}
        : { prewarm: { runtime: prewarm.runtime, options: prewarm.options[role] } }),
    };
    const host = new HostProcess(role, capacity);
    // A host that ends, however, is forgotten once all it held is released.
    void host.disposed.then(() => {
      this.#remove(host);
    });
    const { readPaths, inheritStderr, maxMessageBytes, log } = this.#options;
    host.ready = host.start(
      { readPaths, landlock: this.#filesystemConfinement(), inheritStderr, maxMessageBytes, log },
      this.#confiner,
    );
    return host;
  }

  #remove(host: HostProcess): void {
    const idle = this.#idle[host.role];
    const index = idle.indexOf(host);
    if (index >= 0) idle.splice(index, 1);
    if (this.#assigned[host.role].delete(host)) this.#waiting[host.role].shift()?.();
  }

  /**
   * Leases a VM from `host`, which must start and hand it out within the
   * lease timeout. A host process that doesn't is reported as lost and
   * killed: the main thread may still answer heartbeats while a VM boot hangs
   * in its worker threads.
   */
  async #leaseFrom(
    host: HostProcess,
    runtime: string,
    options: VmOptions,
    signal: AbortSignal | undefined,
  ): Promise<Vm> {
    const { leaseTimeoutMs } = this.#options;
    const timeout = new AbortController();
    const timer = setTimeout(() => {
      timeout.abort(
        new HostLostError(`no VM became available within ${String(leaseTimeoutMs)} ms`),
      );
    }, leaseTimeoutMs);
    const bounded =
      signal === undefined ? timeout.signal : AbortSignal.any([signal, timeout.signal]);
    try {
      await abortable(host.ready, bounded);
      // A VM that arrives after the lease was abandoned is disposed; it can
      // only take resources from this job's own process.
      return await host.provider.lease(runtime, options, bounded);
    } catch (error) {
      if (timeout.signal.aborted && !(signal?.aborted ?? false)) {
        const reason = `no VM within ${String(leaseTimeoutMs)} ms`;
        this.#options.log(`killed a ${host.role} host process: ${reason}`);
        host.kill(`the host process was killed: ${reason}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
