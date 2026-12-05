/**
 * A pool of sandbox host processes, per role, handing out their VMs: slots,
 * waiting for capacity, recycling, the lease timeout, and isolated host
 * processes for retried jobs.
 */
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
  parseSandboxUser,
  type SandboxUser,
} from "./confinement.ts";
import { type HostCapacity, HostProcess, installationRoot } from "./host.ts";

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
  /**
   * How long a host process may take to start and hand out a VM before it
   * counts as lost (`HostLostError`) and gets no more leases. Waiting for a
   * free slot doesn't count. Default 60 s; a VM boots in well under a second.
   */
  leaseTimeoutMs?: number;
  /** Receives notable events, such as a host process being OOM-killed. */
  log?: (message: string) => void;
}

const LEASE_ATTEMPTS = 2;
/** How long a disposed VM may take to report its exit before its slot is reclaimed. */
const DISPOSE_GRACE_MS = 10_000;
const MiB = 1024 * 1024;

/**
 * Runs VMs in long-lived child processes under Node's permission model:
 * no filesystem writes (but their own `oom_score_adj`), reads limited to code
 * and runtime assets, no network (denied since Node 25; host processes refuse
 * to run otherwise; see `sandbox-runtime.ts`), no child processes, no addons, no eval. Student and grader VMs live in
 * separate processes, so a student crashing a process can't take a grader with it.
 */
export class ProcessPool implements VmProvider {
  readonly #options: Required<Omit<ProcessPoolOptions, "user">>;
  readonly #confiner: Confiner;
  readonly #groups: Record<VmRole, HostProcess[]> = { student: [], grader: [] };
  readonly #waiting: Record<VmRole, (() => void)[]> = { student: [], grader: [] };
  /** Host processes of {@link isolated} providers. */
  readonly #isolated = new Set<HostProcess>();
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
      leaseTimeoutMs: options.leaseTimeoutMs ?? 60_000,
      log: options.log ?? (() => undefined),
    };
    this.#confiner = new Confiner({
      ...this.#options,
      user: options.user ?? fromEnvironment("DP_WASM_SANDBOX_USER", parseSandboxUser) ?? "auto",
    });
  }

  /**
   * How host processes will be confined. Rejects if `confine: "cgroup"` was
   * requested but no delegated cgroup is available.
   */
  confinement(): Promise<Confinement> {
    return this.#confiner.confinement();
  }

  async lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    // A host process may die between being picked and answering; try another.
    for (let attempt = 1; ; attempt++) {
      // Waiting for a free slot is bounded by `signal` only: a full pool is
      // not a lost host.
      const host = await this.#acquire(options.role, signal);
      let abandoned: Promise<unknown> | undefined;
      try {
        const vm = await this.#leaseFrom(host, runtime, options, signal, (settled) => {
          abandoned = settled;
        });
        return this.#trackSlot(host, vm);
      } catch (error) {
        // A VM may still be booting for an abandoned lease: its slot stays
        // taken until it is gone, so the host never runs more VMs than it has
        // slots for.
        if (abandoned === undefined) this.#release(host);
        else this.#releaseWhen(host, abandoned, "a VM booted for an abandoned lease did not stop");
        if (!(error instanceof HostLostError) || signal?.aborted || attempt >= LEASE_ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  /**
   * Host processes of its own for one job: one per role, with one slot and
   * no warm VMs, shared with no other job. Close it after the job.
   */
  isolated(): VmProvider {
    const hosts = new Map<VmRole, HostProcess>();
    let closed = false;
    return {
      lease: async (runtime, options, signal) => {
        if (closed || this.#closed) throw new Error("process pool is closed");
        let host = hosts.get(options.role);
        if (host?.alive !== true) {
          host = this.#spawn(options.role, { slots: 1, warm: 0 });
          this.#isolated.add(host);
          hosts.set(options.role, host);
        }
        // The isolated host isn't slot-counted, and is killed after the job.
        return this.#leaseFrom(host, runtime, options, signal, () => undefined);
      },
      close: () => {
        closed = true;
        for (const host of hosts.values()) host.kill();
        return Promise.resolve();
      },
    };
  }

  /**
   * Leases a VM from `host`, which must start and hand it out within the
   * lease timeout. A host process that doesn't is reported as lost and gets
   * no more leases: the main thread may still answer heartbeats while a VM
   * boot hangs in its worker threads.
   */
  async #leaseFrom(
    host: HostProcess,
    runtime: string,
    options: VmOptions,
    signal: AbortSignal | undefined,
    onAbandoned: (settled: Promise<unknown>) => void,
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
    let leased: Promise<Vm> | undefined;
    try {
      await abortable(host.ready, bounded);
      // Not aborted by `bounded` itself: if the lease is abandoned, the VM
      // that may still arrive is disposed here, and `onAbandoned` learns
      // when that is done.
      leased = host.provider.lease(runtime, options);
      return await abortable(leased, bounded);
    } catch (error) {
      if (leased !== undefined && bounded.aborted) {
        onAbandoned(
          leased.then(
            (late) => {
              late.dispose();
              return late.exited;
            },
            () => undefined,
          ),
        );
      }
      if (timeout.signal.aborted && !(signal?.aborted ?? false)) {
        this.#options.log(
          `retired a ${host.role} host process: no VM within ${String(leaseTimeoutMs)} ms`,
        );
        host.retiring = true;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Frees `host`'s slot once `done` settles; if that takes longer than a VM
   * may take to boot and stop, frees it anyway and retires the host, which
   * is killed once its other VMs are done.
   */
  #releaseWhen(host: HostProcess, done: Promise<unknown>, stuck: string): void {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#release(host);
    };
    void done.then(release, release);
    setTimeout(() => {
      if (released) return;
      this.#options.log(`retired a ${host.role} host process: ${stuck}`);
      host.retiring = true;
      release();
    }, this.#options.leaseTimeoutMs + DISPOSE_GRACE_MS).unref();
  }

  /**
   * Frees the VM's slot once it has exited. A disposed VM that doesn't report
   * its exit in time (its teardown hangs in the host process) frees its slot
   * anyway, and its host process is retired: killed once its other VMs are
   * done, which also ends the stuck one.
   */
  #trackSlot(host: HostProcess, vm: Vm): Vm {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#release(host);
    };
    void vm.exited.then(release);
    const dispose = () => {
      vm.dispose();
      if (released) return;
      setTimeout(() => {
        if (released) return;
        this.#options.log(`retired a ${host.role} host process: a VM did not stop`);
        host.retiring = true;
        release();
      }, DISPOSE_GRACE_MS).unref();
    };
    return {
      runtime: vm.runtime,
      exited: vm.exited,
      compile: (...args) => vm.compile(...args),
      load: (...args) => vm.load(...args),
      call: (...args) => vm.call(...args),
      runGrader: (...args) => vm.runGrader(...args),
      dispose,
    };
  }

  /** Stops all host processes. */
  close(): Promise<void> {
    this.#closed = true;
    for (const host of [...this.#groups.student, ...this.#groups.grader, ...this.#isolated]) {
      host.kill();
    }
    for (const waiters of Object.values(this.#waiting))
      for (const wake of waiters.splice(0)) wake();
    return Promise.resolve();
  }

  async #acquire(role: VmRole, signal?: AbortSignal): Promise<HostProcess> {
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
        group.push(this.#spawn(role, { slots: slotsPerProcess, warm: this.#options.warm }));
        continue;
      }
      await this.#wait(role, signal);
    }
  }

  /** Waits until a host process of `role` may have a free slot. */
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

  #release(host: HostProcess): void {
    host.active--;
    if (host.retiring && host.active === 0) host.kill();
    this.#waiting[host.role].shift()?.();
  }

  #spawn(role: VmRole, capacity: HostCapacity): HostProcess {
    const host = new HostProcess(role, capacity);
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
    this.#isolated.delete(host);
    // Waiters may now spawn a replacement.
    for (const wake of this.#waiting[host.role].splice(0)) wake();
  }

  async #start(host: HostProcess): Promise<void> {
    const cgroup = await this.#confiner.cgroup(host.role, host.capacity);
    const { readPaths, inheritStderr, maxMessageBytes, log } = this.#options;
    const user = this.#confiner.users?.[host.role];
    await host.start({ readPaths, inheritStderr, user, maxMessageBytes, log }, cgroup, () => {
      this.#remove(host);
      if (cgroup !== null) void this.#confiner.release(cgroup);
    });
  }
}
