/**
 * Sandbox host processes for jobs: each job gets a student and a grader host
 * process of its own, in a cgroup of its own, killed when the job ends.
 */
import { resolve } from "node:path";

import {
  type Hosts,
  hostName,
  type JobHosts,
  Mailbox,
  maxMessageBytes,
  type ProcessScope,
  type VmRole,
} from "@dp-wasm/core";
import { DEFAULT_LIMITS } from "@dp-wasm/model";
import type * as z from "zod";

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
import { Pool, type PoolMessage } from "./pool.ts";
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
export class ProcessPool implements Hosts {
  readonly processes = true;
  readonly #options: PoolSettings;
  readonly #confiner: Confiner;
  #landlock?: Promise<Landlock>;
  /** Decides the turns, and whether the pool failed; read it to see how things stand. */
  readonly #pool: Pool;
  readonly #post: (message: PoolMessage) => void;
  /** Host processes not torn down yet. */
  readonly #hosts = new Map<number, HostProcess>();
  #nextHost = 0;
  /** Turns waiting to be given, and turns ending. */
  readonly #turns = new Map<number, PromiseWithResolvers<undefined>>();
  readonly #ending = new Map<number, PromiseWithResolvers<undefined>>();
  /** The turn of each job's sandbox. */
  readonly #turnOf = new WeakMap<JobSandbox, number>();
  #nextTurn = 0;
  readonly #closed = Promise.withResolvers<undefined>();
  readonly #failure = new AbortController();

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
    const mailbox = new Mailbox();
    this.#pool = new Pool(
      {
        granted: (turn) => {
          this.#turns.get(turn)?.resolve(undefined);
          this.#turns.delete(turn);
        },
        refused: (turn, error) => {
          this.#turns.get(turn)?.reject(error);
          this.#turns.delete(turn);
        },
        ended: (turn, failure) => {
          const ending = this.#ending.get(turn);
          this.#ending.delete(turn);
          // Whether something the job ran may still run is known as far as
          // the pool knows it, which then fails as a whole.
          if (failure === undefined) ending?.resolve(undefined);
          else ending?.reject(failure);
        },
        killHost: (host, reason) => {
          this.#hosts.get(host)?.kill(reason);
        },
        stopHost: (host) => {
          void this.#hosts.get(host)?.dispose();
        },
        failed: (failure) => {
          this.#failure.abort(failure);
        },
        closed: () => {
          this.#closed.resolve(undefined);
        },
        log: this.#options.log,
      },
      this.#options.jobs,
    );
    this.#post = mailbox.addressOf(this.#pool);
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
    return (this.#landlock ??= checkHostLandlock(this.#options.readPaths));
  }

  /**
   * Host processes for one job, in a cgroup of its own: per role, the job's
   * VMs share one process, started on its first lease, or each VM has one
   * of its own, started once the previous VM's is gone and stopped when the
   * VM exits, which the VM reports once the process is gone (see
   * `JobVms`). The job takes its turn with its first lease; releasing it
   * kills its processes, and the next job's turn comes once all they held
   * is released, which releasing resolves once it is; releasing a job
   * still waiting for its turn cancels that. A teardown that can't be
   * confirmed fails the pool (see {@link failed}), and the release of every
   * job not released by then rejects: what it ran may have run next to what
   * remains.
   */
  forJob(): JobHosts {
    return new PoolJob({
      turn: async (signal) => {
        const turn = await this.#turn(signal);
        const sandbox = this.#confiner.forJob();
        this.#turnOf.set(sandbox, turn);
        return sandbox;
      },
      release: (sandbox, hosts) => this.#releaseJob(sandbox, hosts),
      spawn: (role, scope, sandbox) => this.#spawn(role, scope, sandbox),
      leaseTimeoutMs: this.#options.leaseTimeoutMs,
      log: this.#options.log,
    });
  }

  /**
   * Stops all host processes; resolves once all they held is released, or
   * its release has failed (see {@link failed}).
   */
  close(): Promise<void> {
    this.#post({ type: "close" });
    return this.#closed.promise;
  }

  /**
   * Waits for a job's turn: until fewer than `jobs` jobs have host
   * processes. Waiting is bounded by `signal` only: a busy pool is not a lost
   * host.
   */
  async #turn(signal: AbortSignal): Promise<number> {
    const turn = this.#nextTurn++;
    const waiting = Promise.withResolvers<undefined>();
    this.#turns.set(turn, waiting);
    const cancel = () => {
      this.#post({ type: "cancelTurn", turn, reason: signal.reason });
    };
    this.#post({ type: "askTurn", turn });
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    try {
      await waiting.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    return turn;
  }

  /**
   * Ends a job's turn once its host processes are torn down and its cgroup
   * removed; rejects if the pool has failed by then.
   */
  async #releaseJob(sandbox: JobSandbox, hosts: readonly HostProcess[]): Promise<void> {
    const turn = this.#turnOf.get(sandbox);
    if (turn === undefined) throw new Error("a job's sandbox without a turn");
    const ending = Promise.withResolvers<undefined>();
    this.#ending.set(turn, ending);
    this.#post({ type: "releasing", turn });
    await Promise.all(hosts.map((host) => host.torndown));
    const removed = await sandbox.close().catch(() => false);
    this.#post({ type: "jobReleased", turn, removed });
    await ending.promise;
  }

  #spawn(role: VmRole, scope: ProcessScope, sandbox: JobSandbox): HostProcess {
    // Checked right before: a job that has its turn may get here after the
    // pool closed or failed, e.g. between two tests, and both stop only the
    // processes they find.
    const refusal = this.#pool.refusal;
    if (refusal !== undefined) throw refusal;
    const host = new HostProcess(role, scope);
    const id = this.#nextHost++;
    this.#hosts.set(id, host);
    this.#post({ type: "hostStarted", host: id });
    const { readPaths, inheritStderr, log } = this.#options;
    // A host that ends, however, is forgotten once it is torn down. This is
    // the first to learn how: a job waiting for it finds the pool failed.
    void host.torndown.then((teardown) => {
      this.#hosts.delete(id);
      this.#post({
        type: "hostTorndown",
        host: id,
        remains: teardown.complete
          ? undefined
          : `the ${hostName(role)} host process may still run: ${teardown.reason}`,
      });
    });
    const maxMessageBytes = this.#options.maxMessageBytes[role];
    host.ready = host.start(
      { readPaths, landlock: this.#filesystemConfinement(), inheritStderr, maxMessageBytes, log },
      sandbox,
    );
    return host;
  }
}
