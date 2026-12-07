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
  worseFailure,
} from "../vm.ts";

/** The job deadline passed while waiting for a VM. */
export class JobExpiredError extends Error {
  override name = "JobExpiredError";
}

/**
 * Leases the VMs of one job attempt (or of compiling a grader), within the
 * job deadline if there is one, and keeps track of each until it is torn
 * down, and what they held released (`release`, e.g. closing the job's
 * provider): the result is final only once all is ({@link close}).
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
  readonly #release: (() => Promise<void>) | undefined;
  /**
   * Aborted once no VM may be used: when closing, or once one ended badly
   * (with {@link #failure}). Abandons the leases still going.
   */
  readonly #stopped = new AbortController();
  /** Settle once a lease has failed, or its VM is torn down (or given up on). */
  readonly #pending = new Set<Promise<void>>();
  /**
   * VMs leased and not torn down yet, each with how to give up waiting for
   * it: when it can't even be disposed of, its exit may never come.
   */
  readonly #vms = new Map<Vm, () => void>();
  /** The worst way a VM ended badly, if one did (see `worseFailure`). */
  #failure: Error | undefined;

  constructor(
    provider: VmProvider,
    runtime: string,
    options: { deadline?: Deadline; release?: () => Promise<void> } = {},
  ) {
    this.#provider = provider;
    this.#runtime = runtime;
    this.#jobDeadline = options.deadline;
    this.#release = options.release;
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
   * Disposes of the VMs still there, waits until every lease has settled
   * and every VM is torn down, then releases what they held, whatever
   * happened to the VMs; rejects with the worst of how a VM ended badly and
   * why releasing failed, if either did (see `worseFailure`). Releasing has
   * failed unless it fulfills: whatever it rejects with, even a lost host,
   * the job is neither published nor graded again.
   */
  async close(): Promise<void> {
    if (!this.#stopped.signal.aborted) this.#stopped.abort(new Error("the job's VMs are closed"));
    let unreleased: Error | undefined;
    try {
      for (const vm of [...this.#vms.keys()]) this.#dispose(vm);
      while (this.#pending.size > 0) await Promise.all(this.#pending);
    } finally {
      try {
        await this.#release?.();
      } catch (error) {
        unreleased =
          error instanceof TeardownError
            ? error
            : new Error(`what the job's VMs held couldn't be released: ${reasonOf(error)}`, {
                cause: error,
              });
      }
    }
    const failure = worseFailure(this.#failure, unreleased);
    if (failure !== undefined) throw failure;
  }

  #track(leasing: Promise<Vm>, role: VmRole): void {
    const gone = leasing.then(
      (vm) => this.#own(vm, role),
      (error: unknown) => {
        // A lease that failed otherwise left nothing; its caller reports why.
        if (error instanceof TeardownError || error instanceof HostLostError) this.#fail(error);
      },
    );
    this.#pending.add(gone);
    void gone.then(() => this.#pending.delete(gone));
  }

  /** Keeps track of `vm`, handed over by its lease, until it is torn down. */
  async #own(vm: Vm, role: VmRole): Promise<void> {
    const givenUp = Promise.withResolvers<undefined>();
    this.#vms.set(vm, () => {
      givenUp.resolve(undefined);
    });
    try {
      // Closed as it was handed over: it is this one's to dispose of.
      if (this.#stopped.signal.aborted) this.#dispose(vm);
      const exit = await Promise.race([vm.exited, givenUp.promise]);
      if (exit?.reason === "host_lost") {
        this.#fail(new HostLostError({ [role]: exit.detail ?? HOST_EXITED }));
      }
    } catch (error) {
      this.#fail(
        error instanceof TeardownError
          ? error
          : new TeardownError(`a VM's exit failed: ${reasonOf(error)}`, { cause: error }),
      );
    } finally {
      this.#vms.delete(vm);
    }
  }

  /**
   * Disposes of `vm`. One that can't be disposed of may still run: its
   * teardown has failed, and its exit isn't waited for.
   */
  #dispose(vm: Vm): void {
    try {
      vm.dispose();
    } catch (error) {
      this.#fail(
        new TeardownError(`a VM couldn't be disposed of: ${reasonOf(error)}`, { cause: error }),
      );
      this.#vms.get(vm)?.();
    }
  }

  #fail(failure: TeardownError | HostLostError): void {
    this.#failure = worseFailure(this.#failure, failure);
    if (!this.#stopped.signal.aborted) this.#stopped.abort(failure);
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : "no reason given";
}
