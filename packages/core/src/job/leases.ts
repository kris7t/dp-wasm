/**
 * The VMs of a job attempt, from their leases until they are torn down.
 */
import { Deadline } from "../deadline.ts";
import { TeardownError, type Vm, type VmOptions, type VmProvider } from "../vm.ts";

/** The job deadline passed while waiting for a VM. */
export class JobExpiredError extends Error {
  override name = "JobExpiredError";
}

/**
 * Leases VMs for one job attempt within the job deadline, and keeps track of
 * each until it is torn down: the job's result is final only once all are
 * ({@link close}). That is where a teardown that failed is reported, however
 * the VM was stopped, also one disposed of by its provider because its
 * lease was abandoned. (Providers bound the time a host process may take to
 * hand out a VM, and report a host that doesn't as lost; only they can tell
 * that apart from waiting for capacity.)
 */
export class Leases {
  readonly #provider: VmProvider;
  readonly #runtime: string;
  readonly #jobDeadline: Deadline;
  /** Aborts the leases still going when closing. */
  readonly #closing = new AbortController();
  /** Settle once a lease has failed, or its VM is torn down. */
  readonly #pending = new Set<Promise<void>>();
  /** VMs leased and not torn down yet. */
  readonly #vms = new Set<Vm>();
  /** The first teardown that failed, if one did. */
  #failure: TeardownError | undefined;

  constructor(provider: VmProvider, runtime: string, jobDeadline: Deadline) {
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
    if (this.#closing.signal.aborted) throw new Error("the job's VMs are closed");
    const expired = new AbortController();
    const deadline = new Deadline(this.#jobDeadline.remaining(), () => {
      expired.abort(new JobExpiredError("the job deadline passed while waiting for a VM"));
    });
    const signals = [expired.signal, this.#closing.signal];
    if (signal !== undefined) signals.push(signal);
    const leasing = this.#provider.lease(this.#runtime, options, AbortSignal.any(signals));
    this.#track(leasing);
    try {
      return await leasing;
    } finally {
      deadline.cancel();
    }
  }

  /**
   * Disposes of the VMs still there, and resolves once every lease has
   * settled and every VM is torn down; rejects with a {@link TeardownError}
   * if a teardown failed.
   */
  async close(): Promise<void> {
    this.#closing.abort(new Error("the job's VMs are closed"));
    for (const vm of this.#vms) vm.dispose();
    while (this.#pending.size > 0) await Promise.all(this.#pending);
    if (this.#failure !== undefined) throw this.#failure;
  }

  #track(leasing: Promise<Vm>): void {
    const gone = leasing
      .then((vm) => {
        this.#vms.add(vm);
        if (this.#closing.signal.aborted) vm.dispose();
        return vm.exited.finally(() => this.#vms.delete(vm));
      })
      .then(
        () => undefined,
        (error: unknown) => {
          // A lease that failed otherwise left nothing; its caller reports it.
          if (error instanceof TeardownError) this.#failure ??= error;
        },
      );
    this.#pending.add(gone);
    void gone.then(() => this.#pending.delete(gone));
  }
}
