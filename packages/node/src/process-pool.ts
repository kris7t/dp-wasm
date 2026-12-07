/**
 * Sandbox host processes for jobs: each job gets a student and a grader host
 * process of its own, in a cgroup of its own, killed when the job ends.
 */
import { resolve } from "node:path";

import {
  abortable,
  type Artifact,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  HostLostError,
  maxMessageBytes,
  type Outcome,
  type ProcessScope,
  type Recycled,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";
import { DEFAULT_LIMITS, type GraderHost } from "@dp-wasm/protocol";

import {
  type ConfineMode,
  type Confinement,
  Confiner,
  fromEnvironment,
  type JobSandbox,
  parseConfineMode,
} from "./confinement.ts";
import { parseSandboxUser, type SandboxUser } from "./sandbox-users.ts";
import { checkHostLandlock, defaultHostReadPaths, HostProcess } from "./host.ts";
import type { Landlock } from "./landlock.ts";

export interface ProcessPoolOptions {
  /**
   * Jobs that may have host processes at the same time; a job waits for its
   * processes beyond that. Default 1.
   */
  jobs?: number;
  /**
   * CPUs a job's host processes may use together, when confined in cgroups
   * with the cpu controller (`cpu.max` of the job's cgroup). A running VM
   * uses about one core, and its job's processes take turns; more is for
   * booting VMs, which takes about 0.6 CPU-seconds on about four cores.
   * Default 2. Keep `jobs` × `jobCpus` below the CPUs available, leaving
   * some for the coordinator, so that jobs don't slow down each other's
   * student code.
   */
  jobCpus?: number;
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
   * Largest message accepted from a host process, per role; a host process
   * sending a larger one is killed before the message is read. Defaults to
   * what a host process keeping to the default limits may send (see
   * `maxMessageBytes`).
   */
  maxMessageBytes?: Record<VmRole, number>;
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

/** A pool's options, defaults filled in: frozen, with frozen copies of its sizes per role. */
type PoolSettings = Readonly<
  Required<Omit<ProcessPoolOptions, "user" | "vmMemoryBytes" | "maxMessageBytes">> & {
    vmMemoryBytes: Readonly<Record<VmRole, number>>;
    maxMessageBytes: Readonly<Record<VmRole, number>>;
  }
>;

/** A frozen copy of a size per role. */
function perRole({ student, grader }: Record<VmRole, number>): Readonly<Record<VmRole, number>> {
  return Object.freeze({ student, grader });
}

/**
 * Runs VMs in child processes under Node's permission model: no filesystem
 * writes, reads limited to code and runtime
 * assets, no network (denied since Node 25; host processes refuse to run
 * otherwise; see `sandbox-runtime.ts`), no child processes, no addons, no
 * eval.
 *
 * A host process serves one job ({@link forJob}): student VMs for its
 * compilation and tests, which load the compiled submission without it ever
 * leaving the process, or its grader VMs; or a single VM of the job, where
 * its isolation asks for that. So whatever a submission does to its host
 * process, or a reply does to a grader's, affects that job only.
 */
export class ProcessPool implements VmProvider {
  readonly #options: PoolSettings;
  readonly #confiner: Confiner;
  #landlock?: Promise<Landlock>;
  /** Host processes not released yet. */
  readonly #hosts = new Set<HostProcess>();
  /** Jobs that have (or are getting) host processes. */
  #jobs = 0;
  /** Jobs waiting for their turn. */
  readonly #waiting: (() => void)[] = [];
  /** Releases of jobs' cgroups in progress. */
  readonly #releasing = new Set<Promise<void>>();
  #closed = false;

  constructor(options: ProcessPoolOptions = {}) {
    // Copied, and frozen: a caller changing its options later must not
    // change the limits of the host processes started after.
    this.#options = Object.freeze({
      jobs: options.jobs ?? 1,
      jobCpus: options.jobCpus ?? 2,
      readPaths: options.readPaths?.map((path) => resolve(path)) ?? defaultHostReadPaths(),
      inheritStderr: options.inheritStderr ?? false,
      confine: options.confine ?? fromEnvironment("DP_WASM_CONFINE", parseConfineMode) ?? "auto",
      vmMemoryBytes: perRole(options.vmMemoryBytes ?? { student: 256 * MiB, grader: 512 * MiB }),
      vmOverheadBytes: options.vmOverheadBytes ?? 320 * MiB,
      maxMessageBytes: perRole(options.maxMessageBytes ?? maxMessageBytes(DEFAULT_LIMITS)),
      leaseTimeoutMs: options.leaseTimeoutMs ?? 60_000,
      log: options.log ?? (() => undefined),
    });
    if (!(this.#options.jobCpus > 0 && Number.isFinite(this.#options.jobCpus))) {
      throw new Error(`invalid CPUs per job: ${String(this.#options.jobCpus)}`);
    }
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
   * VMs for one job, from host processes of its own, in a cgroup of its own.
   * Per role, by `scopes` (see `ProcessScope`): the job's VMs share one
   * process (`job`, the default), started on its first lease; or each VM has
   * one of its own (`vm`), started once the previous VM's is gone and killed
   * when the VM exits, which the VM reports once the process is gone. The
   * job takes its turn with its first lease; closing it kills its processes,
   * and the next job's turn comes once all they held is released.
   */
  forJob(scopes: Partial<Record<VmRole, ProcessScope>> = {}): VmProvider {
    /** The job's host processes not released yet. */
    const hosts = new Set<HostProcess>();
    /** The process the job's VMs of a role share, if they do. */
    const shared = new Map<VmRole, HostProcess>();
    /**
     * For a role whose VMs have processes of their own: settles once the
     * process of its last VM, if it got one, is gone.
     */
    const previous = new Map<VmRole, Promise<unknown>>();
    let sandbox: Promise<JobSandbox> | undefined;
    let closed = false;
    // Not narrowed by TypeScript across awaits, unlike reading `closed` directly.
    const isClosed = () => closed;
    const turn = async (signal: AbortSignal | undefined): Promise<JobSandbox> => {
      sandbox ??= this.#turn(signal).then(
        () => this.#confiner.forJob(),
        (error: unknown) => {
          sandbox = undefined;
          throw error;
        },
      );
      const jobSandbox = await sandbox;
      if (isClosed()) throw new Error("the job's VMs are closed");
      return jobSandbox;
    };
    const spawn = (role: VmRole, scope: ProcessScope, jobSandbox: JobSandbox): HostProcess => {
      const host = this.#spawn(role, scope, jobSandbox);
      hosts.add(host);
      void host.disposed.then(() => hosts.delete(host));
      return host;
    };
    const sharedHost = async (role: VmRole, signal: AbortSignal | undefined) => {
      const host = shared.get(role);
      if (host !== undefined) return host;
      const jobSandbox = await turn(signal);
      // Another lease may have started it meanwhile.
      const started = shared.get(role) ?? spawn(role, "job", jobSandbox);
      shared.set(role, started);
      return started;
    };
    const ownHost = async (role: VmRole, signal: AbortSignal | undefined) => {
      const last = previous.get(role) ?? Promise.resolve();
      const { promise: gone, resolve: isGone } = Promise.withResolvers<unknown>();
      previous.set(role, gone);
      let host: HostProcess | undefined;
      try {
        const jobSandbox = await turn(signal);
        // Nothing that ran in the role's last VM may run alongside the next.
        await abortable(last, signal);
        if (isClosed()) throw new Error("the job's VMs are closed");
        host = spawn(role, "vm", jobSandbox);
        return host;
      } finally {
        void (host?.disposed ?? last).then(isGone);
      }
    };
    return {
      lease: async (runtime, options, signal) => {
        if (closed) throw new Error("the job's VMs are closed");
        if ((scopes[options.role] ?? "job") === "job") {
          return this.#leaseFrom(await sharedHost(options.role, signal), runtime, options, signal);
        }
        const host = await ownHost(options.role, signal);
        try {
          return new OwnProcessVm(await this.#leaseFrom(host, runtime, options, signal), host);
        } catch (error) {
          host.kill();
          throw error;
        }
      },
      close: () => {
        if (closed) return Promise.resolve();
        closed = true;
        for (const host of hosts) host.kill();
        void sandbox?.then(
          (jobSandbox) => {
            const released = Promise.all([...hosts].map((host) => host.disposed))
              .then(() => jobSandbox.close())
              .finally(() => {
                this.#releasing.delete(released);
                this.#endTurn();
              });
            this.#releasing.add(released);
          },
          () => undefined,
        );
        return Promise.resolve();
      },
    };
  }

  /**
   * A VM from a host process of its own, in a job of its own, which ends
   * once the VM has exited.
   */
  async lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    const job = this.forJob({ [options.role]: "vm" });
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
    for (const wake of this.#waiting.splice(0)) wake();
    await Promise.all([...this.#hosts].map((host) => host.dispose()));
    // Jobs' cgroups go once their hosts' have.
    while (this.#releasing.size > 0) await Promise.all(this.#releasing);
  }

  /**
   * Waits for a job's turn: until fewer than `jobs` jobs have host
   * processes. Waiting is bounded by `signal` only: a busy pool is not a lost
   * host.
   */
  async #turn(signal: AbortSignal | undefined): Promise<void> {
    for (;;) {
      if (this.#closed) throw new Error("process pool is closed");
      if (this.#jobs < this.#options.jobs) {
        this.#jobs++;
        return;
      }
      await this.#wait(signal);
    }
  }

  #endTurn(): void {
    this.#jobs--;
    this.#waiting.shift()?.();
  }

  /** Waits until a job's turn ends. */
  #wait(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiters = this.#waiting;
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

  #spawn(role: VmRole, scope: ProcessScope, sandbox: JobSandbox): HostProcess {
    const host = new HostProcess(role, scope);
    this.#hosts.add(host);
    // A host that ends, however, is forgotten once all it held is released.
    void host.disposed.then(() => this.#hosts.delete(host));
    const { readPaths, inheritStderr, log } = this.#options;
    const maxMessageBytes = this.#options.maxMessageBytes[role];
    host.ready = host.start(
      { readPaths, landlock: this.#filesystemConfinement(), inheritStderr, maxMessageBytes, log },
      sandbox,
    );
    return host;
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
        new HostLostError({
          [options.role]: `no VM became available within ${String(leaseTimeoutMs)} ms`,
        }),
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
        host.kill(`killed: ${reason}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * A VM with a host process of its own: the process is killed when the VM
 * exits, and the VM reports its exit once the process is gone, so that
 * nothing that ran in it remains (see `Vm.exited`).
 */
class OwnProcessVm implements Vm {
  readonly runtime: string;
  readonly exited: Promise<VmExit>;
  readonly #vm: Vm;

  constructor(vm: Vm, host: HostProcess) {
    this.#vm = vm;
    this.runtime = vm.runtime;
    this.exited = vm.exited.then(async (exit) => {
      host.kill();
      await host.disposed;
      return exit;
    });
  }

  compile(source: string, fileName: string, timeoutMs: number): Promise<Outcome<CompileOutcome>> {
    return this.#vm.compile(source, fileName, timeoutMs);
  }

  load(artifact: Artifact, timeoutMs: number, executionBudgetMs: number) {
    return this.#vm.load(artifact, timeoutMs, executionBudgetMs);
  }

  call(payload: Uint8Array): Promise<VmCallOutcome> {
    return this.#vm.call(payload);
  }

  compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>> {
    return this.#vm.compileGrader(code, timeoutMs);
  }

  runGrader(artifact: Uint8Array, test: number, host: GraderHost, timeoutMs: number) {
    return this.#vm.runGrader(artifact, test, host, timeoutMs);
  }

  recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    return this.#vm.recycle(reset, timeoutMs);
  }

  dispose(): void {
    this.#vm.dispose();
  }
}
