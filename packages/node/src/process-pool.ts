/**
 * Sandbox host processes for jobs: each job gets a student and a grader host
 * process of its own, in a cgroup of its own, killed when the job ends.
 */
import { resolve } from "node:path";

import {
  abortable,
  HostLostError,
  hostName,
  maxMessageBytes,
  type ProcessScope,
  TeardownError,
  type Vm,
  type VmOptions,
  type VmOwner,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";
import { DEFAULT_LIMITS } from "@dp-wasm/model";
import type * as z from "zod";

import {
  type ConfineMode,
  type Confinement,
  Confiner,
  type ConfinerOptions,
  fromEnvironment,
  type JobSandbox,
  parseConfineMode,
} from "./confinement.ts";
import { parseSandboxUser, type SandboxUser } from "./sandbox-users.ts";
import { type HostEnvironment, HostProcess } from "./host.ts";
import { checkHostLandlock, defaultHostReadPaths, nodeHost } from "./node-host.ts";
import type { Landlock } from "./landlock.ts";
import { PoolJob } from "./pool-job.ts";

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
  user?: z.input<typeof SandboxUser>;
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

/** Only the public ProcessPool selects how processes are spawned and confined. */
export interface PoolEnvironment extends HostEnvironment {
  landlock(readPaths: string[]): Promise<Landlock>;
  confiner(options: ConfinerOptions): Pick<Confiner, "confinement" | "forJob">;
}

export class Pool implements VmProvider {
  readonly #env: PoolEnvironment;
  readonly #options: PoolSettings;
  readonly #confiner: Pick<Confiner, "confinement" | "forJob">;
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
  readonly #failure = new AbortController();

  constructor(options: ProcessPoolOptions, env: PoolEnvironment) {
    this.#env = env;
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
    this.#confiner = env.confiner({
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

  /**
   * Aborted with a `TeardownError` once a teardown can't be confirmed: a
   * host process, or something a job ran, may still run. The pool has then
   * failed: it kills every host process and starts no more, so no job runs
   * next to what may remain. Stop using it, and look into the cause.
   */
  get failed(): AbortSignal {
    return this.#failure.signal;
  }

  #filesystemConfinement(): Promise<Landlock> {
    return (this.#landlock ??= this.#env.landlock(this.#options.readPaths));
  }

  /**
   * VMs for one job, from host processes of its own, in a cgroup of its own.
   * Per role, by `scopes` (see `ProcessScope`): the job's VMs share one
   * process (`job`, the default), started on its first lease; or each VM has
   * one of its own (`vm`), started once the previous VM's is gone and killed
   * when the VM exits, which the VM reports once the process is gone. The
   * job takes its turn with its first lease; closing it kills its processes,
   * and the next job's turn comes once all they held is released, which
   * closing resolves once it is; closing a job still waiting for its turn
   * cancels that. A teardown that can't be confirmed fails
   * the pool (see {@link failed}), and the close of every job not closed by
   * then rejects: what it ran may have run next to what remains.
   */
  forJob(scopes: Partial<Record<VmRole, ProcessScope>> = {}): VmProvider {
    return new PoolJob(scopes, {
      clock: this.#env.clock,
      turn: async (signal) => {
        await this.#turn(signal);
        return this.#confiner.forJob();
      },
      release: (sandbox, hosts) => this.#releaseJob(sandbox, hosts),
      spawn: (role, scope, sandbox) => this.#spawn(role, scope, sandbox),
      leaseFrom: (host, runtime, options, signal) =>
        this.#leaseFrom(host, runtime, options, signal),
      log: this.#options.log,
    });
  }

  /**
   * A VM from a host process of its own, in a job of its own, which ends
   * once the VM has exited.
   */
  async lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    const job = this.forJob({ [options.role]: "vm" });
    // Closed once its VM ended; a release that failed shows in the VM's end,
    // and in `failed`.
    const close = () => job.close().catch(() => undefined);
    const closing: VmOwner = {
      signal: owner.signal,
      adopt: (vm) => {
        const adopted = owner.adopt(vm);
        void adopted.exited.then(close);
        return adopted;
      },
    };
    try {
      return await job.lease(runtime, options, closing);
    } catch (error) {
      // Its release failing, the coordinator's own, matters more.
      const unreleased = await job.close().then(
        () => undefined,
        (closed: unknown) => closed,
      );
      throw unreleased ?? error;
    }
  }

  /**
   * Stops all host processes; resolves once all they held is released, or
   * its release has failed (see {@link failed}).
   */
  async close(): Promise<void> {
    this.#closed = true;
    for (const wake of this.#waiting.splice(0)) wake();
    await Promise.all([...this.#hosts].map((host) => host.dispose()));
    // Jobs' cgroups go once their hosts' have.
    while (this.#releasing.size > 0) await Promise.all(this.#releasing);
  }

  /**
   * Fails the pool: what a job ran may still run (`remains`). Every host
   * process is killed, so that nothing runs next to it, and none starts again.
   */
  #fail(remains: string): void {
    if (this.#failure.signal.aborted) return;
    const error = new TeardownError(remains);
    this.#options.log(`stopping all sandbox processes: ${remains}`);
    this.#failure.abort(error);
    for (const wake of this.#waiting.splice(0)) wake();
    for (const host of this.#hosts) host.kill(`killed: ${remains}`);
  }

  /** Throws if no host process may start. */
  #checkOpen(): void {
    if (this.#closed) throw new Error("process pool is closed");
    this.#failure.signal.throwIfAborted();
  }

  /**
   * Waits for a job's turn: until fewer than `jobs` jobs have host
   * processes. Waiting is bounded by `signal` only: a busy pool is not a lost
   * host.
   */
  async #turn(signal: AbortSignal | undefined): Promise<void> {
    for (;;) {
      this.#checkOpen();
      if (this.#jobs < this.#options.jobs) {
        this.#jobs++;
        return;
      }
      await this.#wait(signal);
    }
  }

  /**
   * Ends a job's turn once its host processes are torn down and its cgroup
   * removed; rejects if the pool has failed by then.
   */
  async #releaseJob(sandbox: JobSandbox, hosts: readonly HostProcess[]): Promise<void> {
    const released = (async () => {
      await Promise.all(hosts.map((host) => host.torndown));
      const removed = await sandbox.close().catch(() => false);
      if (!removed) this.#fail("a job's cgroup couldn't be removed");
      this.#endTurn();
    })();
    this.#releasing.add(released);
    await released;
    this.#releasing.delete(released);
    // Whether something the job ran may still run is known as far as the
    // pool knows it, which then fails as a whole.
    this.#failure.signal.throwIfAborted();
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
    // Checked right before: a job that has its turn may get here after the
    // pool closed or failed, e.g. between two tests, and both stop only the
    // processes they find.
    this.#checkOpen();
    const host = new HostProcess(role, scope, this.#env);
    this.#hosts.add(host);
    const { readPaths, inheritStderr, log } = this.#options;
    // A host that ends, however, is forgotten once it is torn down. This is
    // the first to learn how: a job waiting for it finds the pool failed.
    void host.torndown.then((teardown) => {
      this.#hosts.delete(host);
      if (!teardown.complete) {
        this.#fail(`the ${hostName(role)} host process may still run: ${teardown.reason}`);
      }
    });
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
   * killed (before the lease is abandoned, which then needn't wait for its
   * VM): the main thread may still answer heartbeats while a VM boot hangs
   * in its worker threads.
   */
  async #leaseFrom(
    host: HostProcess,
    runtime: string,
    options: VmOptions,
    owner: VmOwner,
  ): Promise<Vm> {
    const { leaseTimeoutMs } = this.#options;
    const timeout = new AbortController();
    const cancel = this.#env.clock.after(leaseTimeoutMs, () => {
      // The same loss, whether the lease reports it or its VMs do.
      const lost = `no VM became available within ${String(leaseTimeoutMs)} ms`;
      this.#options.log(
        `killed a ${host.role} host process: no VM within ${String(leaseTimeoutMs)} ms`,
      );
      host.kill(lost);
      timeout.abort(new HostLostError({ [options.role]: lost }));
    });
    const bounded = AbortSignal.any([owner.signal, timeout.signal]);
    try {
      await abortable(host.ready, bounded);
      return await host.provider.lease(runtime, options, {
        signal: bounded,
        adopt: (vm) => owner.adopt(vm),
      });
    } finally {
      cancel();
    }
  }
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
export class ProcessPool extends Pool {
  constructor(options: ProcessPoolOptions = {}) {
    super(options, {
      ...nodeHost,
      landlock: checkHostLandlock,
      confiner: (settings) => new Confiner(settings),
    });
  }
}
