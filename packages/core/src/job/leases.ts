/**
 * The VMs of a job attempt, or of compiling a grader: their owner, and what
 * their ends mean for the job.
 */
import { MAX_TEXT } from "../bounds.ts";
import { Deadline, truncate } from "../deadline.ts";
import { type Lease, VmScope } from "../owner.ts";
import {
  HOST_EXITED,
  HostLostError,
  type HostLosses,
  reasonOf,
  TeardownError,
  type VmExit,
  type VmOptions,
  type VmProvider,
  type VmRole,
} from "../vm.ts";

/** The job deadline passed while waiting for a VM. */
export class JobExpiredError extends Error {
  override name = "JobExpiredError";
}

/**
 * How a job's VMs ended, and whether what they held was released: decides
 * whether its result may be published, or it may be graded again.
 *
 * - `clean`: all was released, and no host was lost;
 * - `lost`: all was released, but a host process was lost: the job may be
 *   graded again;
 * - `failed`: something the job ran may still run, or what its VMs held
 *   wasn't released (releasing didn't fulfill, whatever it rejected with):
 *   the job fails, and isn't graded again.
 */
export type Cleanup =
  { kind: "clean" } | { kind: "lost"; losses: HostLosses } | { kind: "failed"; detail: string };

/**
 * Owns the VMs of one job attempt (or of compiling a grader): leases them,
 * within the job deadline if there is one, keeps track of each until it
 * ends, and judges what their ends mean ({@link close}).
 *
 * A lost host stops the job even between VMs (`VmProvider.onHostLost`).
 * A lease failing because its host was lost or a VM ending `host_lost` or
 * `unconfirmed` also stops it. No VM is leased or handed out again, and
 * the VMs still there are disposed of. Only releasing (`release`, e.g.
 * closing the job's provider, which tears its host processes down) can
 * confirm that what a VM ran is gone.
 */
export class Leases {
  readonly #unsubscribe: (() => void) | undefined;
  readonly #provider: VmProvider;
  readonly #runtime: string;
  readonly #jobDeadline: Deadline | undefined;
  readonly #release: (() => Promise<void>) | undefined;
  readonly #scope = new VmScope({
    ended: (exit, role) => {
      this.#ended(exit, role);
    },
    failed: (error) => {
      if (error instanceof HostLostError) this.#lose(error.losses);
    },
  });
  /** Hosts lost, by role. */
  readonly #lost: HostLosses = {};
  /** Why a VM's teardown is unconfirmed, for the first of them; and how many. */
  #unconfirmed: { detail: string; count: number } | undefined;

  constructor(
    provider: VmProvider,
    runtime: string,
    options: { deadline?: Deadline; release?: () => Promise<void> } = {},
  ) {
    this.#provider = provider;
    this.#runtime = runtime;
    this.#jobDeadline = options.deadline;
    this.#release = options.release;
    this.#unsubscribe = provider.onHostLost?.((losses) => {
      this.#lose(losses);
    });
  }

  /**
   * Leases a VM, given up if the job deadline passes first (its `vm` then
   * rejects with {@link JobExpiredError}), or `signal` aborts.
   */
  lease(options: VmOptions, signal?: AbortSignal): Lease {
    const signals: AbortSignal[] = [];
    if (signal !== undefined) signals.push(signal);
    let deadline: Deadline | undefined;
    if (this.#jobDeadline !== undefined) {
      const expired = new AbortController();
      deadline = new Deadline(
        this.#jobDeadline.remaining(),
        () => {
          expired.abort(new JobExpiredError("the job deadline passed while waiting for a VM"));
        },
        this.#jobDeadline.clock,
      );
      signals.push(expired.signal);
    }
    const lease = this.#scope.lease(
      this.#provider,
      this.#runtime,
      options,
      signals.length === 0 ? undefined : AbortSignal.any(signals),
    );
    const done = () => deadline?.cancel();
    void lease.vm.then(done, done);
    return lease;
  }

  /**
   * Throws if no VM of the job may be used any more, kept ones included:
   * once one ended badly (why), or when closing.
   */
  throwIfStopped(): void {
    this.#scope.signal.throwIfAborted();
  }

  /**
   * Disposes of the VMs still there, waits until every lease has settled and
   * every VM ended, then releases what they held, whatever happened to them;
   * resolves with what that means for the job. Never rejects.
   */
  async close(): Promise<Cleanup> {
    let unreleased: string | undefined;
    try {
      this.#scope.close(new Error("the job's VMs are closed"));
      await this.#scope.drained();
    } finally {
      try {
        await this.#release?.();
      } catch (error) {
        unreleased = `what the job's VMs held couldn't be released: ${reasonOf(error)}`;
      } finally {
        this.#unsubscribe?.();
      }
    }
    const failures: string[] = [];
    if (this.#unconfirmed !== undefined) {
      const { detail, count } = this.#unconfirmed;
      failures.push(count === 1 ? detail : `${detail} (and ${String(count - 1)} more)`);
    }
    if (unreleased !== undefined) failures.push(unreleased);
    if (failures.length > 0) return { kind: "failed", detail: failures.join("; ") };
    if (Object.keys(this.#lost).length > 0) return { kind: "lost", losses: { ...this.#lost } };
    return { kind: "clean" };
  }

  #ended(exit: VmExit, role: VmRole): void {
    if (exit.reason === "host_lost") {
      this.#lose({ [role]: exit.detail ?? HOST_EXITED });
    } else if (exit.reason === "unconfirmed") {
      const detail = truncate(`what a VM ran may still run: ${exit.detail ?? "unknown"}`, MAX_TEXT);
      const first = this.#unconfirmed;
      this.#unconfirmed = { detail: first?.detail ?? detail, count: (first?.count ?? 0) + 1 };
      this.#scope.close(new TeardownError(detail));
    }
  }

  #lose(losses: HostLosses): void {
    for (const [role, detail] of Object.entries(losses) as [VmRole, string][]) {
      this.#lost[role] ??= detail;
    }
    this.#scope.close(new HostLostError(losses));
  }
}
