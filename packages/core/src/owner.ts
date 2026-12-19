/**
 * Owning VMs: from the moment each exists until it ends (see `VmOwner`).
 */
import type { GraderHost } from "./grader.ts";
import {
  type Artifact,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderRun,
  type Outcome,
  reasonOf,
  type Recycled,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmOwner,
  type VmProvider,
  type VmRole,
} from "./vm.ts";

/** What a {@link VmScope} tells its owner of how its leases and VMs ended. */
export interface VmEnds {
  /** A VM leased for `role` ended so. */
  ended(exit: VmExit, role: VmRole): void;
  /** A lease for `role` failed so. */
  failed(error: unknown, role: VmRole): void;
}

/** One lease of a {@link VmScope}. */
export interface Lease {
  /** The VM, once it can be used; rejects if it can't, or the lease was given up. */
  readonly vm: Promise<Vm>;
  /** Settles once the lease has settled and its VM, if it got one, has ended. */
  readonly gone: Promise<void>;
}

/**
 * Owns the VMs of its leases, each from the moment it exists (see
 * `VmOwner`) until it ends, and keeps track of the leases that may still
 * create one. A lease given up, or one that fails, has its VM disposed of;
 * closing the scope gives up all of them, and disposes of every VM.
 */
export class VmScope {
  readonly #controller = new AbortController();
  readonly #ends: VmEnds | undefined;
  /** VMs adopted and not ended yet. */
  readonly #vms = new Set<Vm>();
  /** The `gone` of each lease that isn't yet. */
  readonly #pending = new Set<Promise<void>>();

  constructor(ends?: VmEnds) {
    this.#ends = ends;
  }

  /** Aborted once the scope is closed. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /**
   * Leases a VM from `provider`, given up once `signal` aborts or the scope
   * closes: then the caller stops waiting, and the VM, whenever it is
   * adopted, is disposed of.
   */
  lease(provider: VmProvider, runtime: string, options: VmOptions, signal?: AbortSignal): Lease {
    const leaseSignal = signal === undefined ? this.signal : AbortSignal.any([this.signal, signal]);
    let adopted: Vm | undefined;
    let settled = false;
    const ended = Promise.withResolvers<undefined>();
    const owner: VmOwner = {
      signal: leaseSignal,
      adopt: (vm) => {
        if (adopted !== undefined) throw new Error("a lease adopts one VM");
        const guarded = guardVm(vm);
        adopted = guarded;
        this.#vms.add(guarded);
        void guarded.exited.then((exit) => {
          this.#vms.delete(guarded);
          this.#ends?.ended(exit, options.role);
          ended.resolve(undefined);
        });
        // Given up already, or adopted after the lease settled, which only
        // a provider breaking its contract does: it won't be handed out, and
        // the scope waits for its end all the same.
        if (settled) {
          this.#pending.add(ended.promise);
          void ended.promise.then(() => this.#pending.delete(ended.promise));
        }
        if (leaseSignal.aborted || settled) guarded.dispose();
        return guarded;
      },
    };
    // Whether the lease was given up, or its VM handed out, is decided once,
    // when the lease settles: until then, giving it up disposes of the VM.
    const giveUp = Promise.withResolvers<never>();
    const onAbort = () => {
      adopted?.dispose();
      giveUp.reject(leaseSignal.reason as Error);
    };
    if (leaseSignal.aborted) onAbort();
    else leaseSignal.addEventListener("abort", onAbort, { once: true });

    const leasing = provider.lease(runtime, options, owner).then(
      (vm) => {
        settled = true;
        leaseSignal.removeEventListener("abort", onAbort);
        if (vm !== adopted) {
          adopted?.dispose();
          throw new Error("the provider handed out a VM it didn't adopt");
        }
        if (leaseSignal.aborted) {
          vm.dispose();
          throw leaseSignal.reason as Error;
        }
        return vm;
      },
      (error: unknown) => {
        settled = true;
        leaseSignal.removeEventListener("abort", onAbort);
        // It won't be handed out.
        adopted?.dispose();
        this.#ends?.failed(error, options.role);
        throw error;
      },
    );
    const gone = leasing
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => (adopted === undefined ? undefined : ended.promise));
    this.#pending.add(gone);
    void gone.then(() => this.#pending.delete(gone));
    // The caller stops waiting once the lease is given up, or has the VM:
    // whichever comes first, as decided above.
    giveUp.promise.catch(() => undefined);
    return { vm: Promise.race([leasing, giveUp.promise]), gone };
  }

  /** Gives up every lease still going, and disposes of every VM. */
  close(reason: Error = new Error("the VMs are closed")): void {
    if (!this.#controller.signal.aborted) this.#controller.abort(reason);
    for (const vm of this.#vms) vm.dispose();
  }

  /** Settles once every lease so far has settled and every VM ended. */
  async drained(): Promise<void> {
    while (this.#pending.size > 0) await Promise.all(this.#pending);
  }
}

/**
 * `vm`, keeping to the contract of a VM's end whatever it does: its
 * `dispose` never throws, and its `exited` never rejects. If disposing of it
 * throws, or its exit fails, it has ended `unconfirmed`: what it ran may
 * still run (its exit, which may never come, isn't waited for).
 */
export function guardVm(vm: Vm): Vm {
  return vm instanceof GuardedVm ? vm : new GuardedVm(vm);
}

class GuardedVm implements Vm {
  readonly runtime: string;
  readonly exited: Promise<VmExit>;
  readonly #vm: Vm;
  readonly #undisposable: (exit: VmExit) => void;

  constructor(vm: Vm) {
    this.#vm = vm;
    this.runtime = vm.runtime;
    const undisposable = Promise.withResolvers<VmExit>();
    this.#undisposable = undisposable.resolve;
    this.exited = Promise.race([
      vm.exited.catch((error: unknown): VmExit => ({
        reason: "unconfirmed",
        detail: `its exit failed: ${reasonOf(error)}`,
      })),
      undisposable.promise,
    ]);
  }

  compile(source: string, fileName: string, timeoutMs: number): Promise<Outcome<CompileOutcome>> {
    return this.#vm.compile(source, fileName, timeoutMs);
  }

  load(
    artifact: Artifact,
    timeoutMs: number,
    executionBudgetMs: number,
  ): Promise<Outcome<undefined>> {
    return this.#vm.load(artifact, timeoutMs, executionBudgetMs);
  }

  call(payload: Uint8Array): Promise<VmCallOutcome> {
    return this.#vm.call(payload);
  }

  compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>> {
    return this.#vm.compileGrader(code, timeoutMs);
  }

  runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
    modules?: readonly Uint8Array[],
  ): Promise<Outcome<GraderRun>> {
    return this.#vm.runGrader(artifact, test, host, timeoutMs, modules);
  }

  recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    return this.#vm.recycle(reset, timeoutMs);
  }

  dispose(): void {
    try {
      this.#vm.dispose();
    } catch (error) {
      this.#undisposable({
        reason: "unconfirmed",
        detail: `it couldn't be disposed of: ${reasonOf(error)}`,
      });
    }
  }
}
