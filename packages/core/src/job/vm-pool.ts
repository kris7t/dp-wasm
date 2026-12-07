/**
 * The VMs a job runs its tests in, of one role: each test's VM is kept for
 * the next test as the isolation mode allows.
 */
import type { IsolationMode } from "@dp-wasm/protocol";

import { Deadline, EXPIRED, within } from "../deadline.ts";
import {
  HOST_EXITED,
  TeardownError,
  type Vm,
  type VmExit,
  type VmOptions,
  type VmOutputChunk,
} from "../vm.ts";
import type { Leases } from "./leases.ts";
import { stopVm } from "./vm-results.ts";

/** What a test's VM left once the test ended (see {@link VmPool.release}). */
export interface Released {
  output: VmOutputChunk[];
  studentVmMs?: number | undefined;
  /** How the VM stopped, if it was stopped. */
  exit?: VmExit | undefined;
  /** Why the VM's host process was lost, if it was. */
  lost?: string | undefined;
  /** Why what the VM ran may still run, if its teardown failed (see {@link TeardownError}). */
  remains?: string | undefined;
}

export interface VmPoolOptions {
  leases: Leases;
  vmOptions: VmOptions;
  mode: IsolationMode;
  /** Bounds ending a test without stopping its VM (see {@link Vm.recycle}). */
  recycleTimeoutMs: number;
  jobDeadline: Deadline;
}

/**
 * Holds at most one idle VM: tests of one pool run one after another, each
 * giving its VM back (or disposing of it) before the next takes one.
 */
export class VmPool {
  readonly #options: VmPoolOptions;
  #idle: Vm | undefined;
  /**
   * Settles once the last VM handed out is torn down. A host process has
   * room for one VM (see `Vm.exited`), and a stopped VM holds its memory
   * until then.
   */
  #last: Promise<unknown> = Promise.resolve();

  constructor(options: VmPoolOptions) {
    this.#options = options;
  }

  /**
   * The VM of the previous test, if it was kept (`reused`), or a fresh one,
   * leased once the last VM is torn down. A kept VM may have stopped since:
   * a test that can't use it should {@link release} it (or dispose of it)
   * and take another. Rejects as `Leases.lease` does.
   */
  async take(): Promise<{ vm: Vm; reused: boolean }> {
    const vm = this.#idle;
    this.#idle = undefined;
    if (vm !== undefined) return { vm, reused: true };
    // A failed teardown is reported where the VM was stopped, or by the provider.
    await this.#last;
    const fresh = await this.#options.leases.lease(this.#options.vmOptions);
    this.#last = fresh.exited.catch(() => undefined);
    return { vm: fresh, reused: false };
  }

  /**
   * Ends `vm`'s test. A VM whose test ended normally (`clean`) is kept for
   * the next one, unless the isolation mode gives each test a VM of its own
   * (`vm`, `process`) or the VM can't be reset; any other is stopped, and
   * torn down before this resolves.
   */
  async release(vm: Vm, clean: boolean): Promise<Released> {
    const { mode, recycleTimeoutMs, jobDeadline } = this.#options;
    if (!clean || mode === "vm" || mode === "process") return stop(vm);

    const deadline = new Deadline(Math.min(recycleTimeoutMs, jobDeadline.remaining()));
    let outcome;
    try {
      outcome = await within(vm.recycle(mode === "reset", deadline.remaining()), deadline);
    } finally {
      deadline.cancel();
    }
    if (outcome === EXPIRED) return stop(vm);
    if (!outcome.ok) {
      const released = await stop(vm);
      if (outcome.failure.kind !== "host_lost") return released;
      return { ...released, lost: outcome.failure.detail ?? HOST_EXITED };
    }

    const { reusable, output = [], studentVmMs } = outcome.value;
    if (reusable) {
      this.#idle = vm;
      return { output, studentVmMs };
    }
    const rest = await stop(vm);
    return { ...rest, output: [...output, ...rest.output], studentVmMs };
  }

  /** Stops the VM kept for a next test, if there is one. */
  async close(): Promise<Released | undefined> {
    const vm = this.#idle;
    this.#idle = undefined;
    return vm === undefined ? undefined : stop(vm);
  }
}

async function stop(vm: Vm): Promise<Released> {
  let exit;
  try {
    exit = await stopVm(vm);
  } catch (error) {
    if (!(error instanceof TeardownError)) throw error;
    return { output: [], remains: error.message };
  }
  return { output: exit.output ?? [], studentVmMs: exit.studentVmMs, exit };
}
