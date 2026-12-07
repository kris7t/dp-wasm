/**
 * The VMs of a job attempt, or of compiling a grader, from their leases
 * until they are torn down.
 */
import { Deadline } from "../deadline.ts";
import {
  HOST_EXITED,
  HostLostError,
  TeardownError,
  type Vm,
  type VmOptions,
  type VmProvider,
  type VmRole,
} from "../vm.ts";

/** The job deadline passed while waiting for a VM. */
export class JobExpiredError extends Error {
  override name = "JobExpiredError";
}

/**
 * Leases the VMs of one job attempt (or of compiling a grader), within the
 * job deadline if there is one, and keeps track of each until it is torn
 * down: the result is final only once all are ({@link close}).
 *
 * This is where how the VMs ended is judged, however each was stopped,
 * also one disposed of by its provider because its lease was abandoned. A
 * VM ends badly if its host process was lost (it exits `host_lost`, or its
 * lease fails with a {@link HostLostError}): the attempt is then graded
 * again. Or worse, if its teardown failed ({@link TeardownError}): what it
 * ran may still run, and the job fails. Either way, no VM is used after,
 * and leases still going are abandoned, so the job stops at its next VM.
 * Callers may notice such ends earlier, to stop sooner; this is what makes
 * sure none is missed. (Providers bound the time a host process may take
 * to hand out a VM, and report a host that doesn't as lost; only they can
 * tell that apart from waiting for capacity.)
 */
export class Leases {
  readonly #provider: VmProvider;
  readonly #runtime: string;
  readonly #jobDeadline: Deadline | undefined;
  /**
   * Aborted once no VM may be used: when closing, or once one ended badly
   * (with {@link #failure}). Abandons the leases still going.
   */
  readonly #stopped = new AbortController();
  /** Settle once a lease has failed, or its VM is torn down. */
  readonly #pending = new Set<Promise<void>>();
  /** VMs leased and not torn down yet. */
  readonly #vms = new Set<Vm>();
  /** The worst way a VM ended badly, if one did: a failed teardown over a lost host. */
  #failure: TeardownError | HostLostError | undefined;

  constructor(provider: VmProvider, runtime: string, jobDeadline?: Deadline) {
    this.#provider = provider;
    this.#runtime = runtime;
    this.#jobDeadline = jobDeadline;
  }

  /**
   * A VM, unless the job deadline passes first (then rejects with
   * {@link JobExpiredError}) or `signal` aborts: as for any lease (see
   * `VmProvider.lease`), nothing of it remains then.
   */
  async lease(options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    this.throwIfStopped();
    const expired = new AbortController();
    const deadline =
      this.#jobDeadline &&
      new Deadline(this.#jobDeadline.remaining(), () => {
        expired.abort(new JobExpiredError("the job deadline passed while waiting for a VM"));
      });
    const signals = [expired.signal, this.#stopped.signal];
    if (signal !== undefined) signals.push(signal);
    const leasing = this.#provider.lease(this.#runtime, options, AbortSignal.any(signals));
    this.#track(leasing, options.role);
    try {
      return await leasing;
    } finally {
      deadline?.cancel();
    }
  }

  /**
   * Throws if no VM of the job may be used any more, kept ones included:
   * once one ended badly (why), or when closing.
   */
  throwIfStopped(): void {
    this.#stopped.signal.throwIfAborted();
  }

  /**
   * Disposes of the VMs still there, and resolves once every lease has
   * settled and every VM is torn down; rejects with how a VM ended badly,
   * if one did: a {@link TeardownError}, or else a {@link HostLostError}.
   */
  async close(): Promise<void> {
    if (!this.#stopped.signal.aborted) this.#stopped.abort(new Error("the job's VMs are closed"));
    for (const vm of this.#vms) vm.dispose();
    while (this.#pending.size > 0) await Promise.all(this.#pending);
    if (this.#failure !== undefined) throw this.#failure;
  }

  #track(leasing: Promise<Vm>, role: VmRole): void {
    const gone = leasing
      .then((vm) => {
        this.#vms.add(vm);
        if (this.#stopped.signal.aborted) vm.dispose();
        return vm.exited.finally(() => this.#vms.delete(vm));
      })
      .then(
        (exit) => {
          if (exit.reason === "host_lost") {
            this.#fail(new HostLostError({ [role]: exit.detail ?? HOST_EXITED }));
          }
        },
        (error: unknown) => {
          // A lease that failed otherwise left nothing; its caller reports why.
          if (error instanceof TeardownError || error instanceof HostLostError) this.#fail(error);
        },
      );
    this.#pending.add(gone);
    void gone.then(() => this.#pending.delete(gone));
  }

  #fail(failure: TeardownError | HostLostError): void {
    if (this.#failure instanceof TeardownError) return;
    if (this.#failure === undefined || failure instanceof TeardownError) this.#failure = failure;
    if (!this.#stopped.signal.aborted) this.#stopped.abort(failure);
  }
}
