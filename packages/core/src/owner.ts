/**
 * Keeping to the contract of a VM's end (see `Vm.exited`), whatever the VM does.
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
} from "./vm.ts";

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
  ): Promise<Outcome<GraderRun>> {
    return this.#vm.runGrader(artifact, test, host, timeoutMs);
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
