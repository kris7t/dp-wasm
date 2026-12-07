/**
 * The VMs a job runs its tests in, of one role: each test's VM is kept for
 * the next test as the isolation mode allows.
 */
import type { IsolationMode } from "@dp-wasm/protocol";

import { abortable, Deadline, EXPIRED, within } from "../deadline.ts";
import { Slot } from "../slot.ts";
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
 * The VMs of one role for a job's tests, one at a time: a host process has
 * room for one (see `Vm.exited`), and a VM holds its memory from its boot
 * until it is torn down. Tests run one after another, each giving its VM
 * back ({@link release}) or disposing of it before the next takes one; the
 * VM is kept for the next test as the isolation mode allows.
 */
export class VmPool {
  readonly #options: VmPoolOptions;
  /** Held from a lease until the VM leased, if any, is torn down. */
  readonly #slot = new Slot();
  /** The VM kept for the next test, if any. */
  #idle: Vm | undefined;
  /** VMs leased and not torn down yet. */
  readonly #vms = new Set<Vm>();
  #closed = false;

  constructor(options: VmPoolOptions) {
    this.#options = options;
  }

  /**
   * The VM of the previous test, if it was kept (`reused`), or a fresh one,
   * leased once the last VM is torn down. A kept VM may have stopped since:
   * a test that can't use it should {@link release} it (or dispose of it)
   * and take another. Rejects as `Leases.lease` does, and with `signal`'s
   * reason once it aborts: a take abandoned before its lease starts leases
   * nothing, and a VM that arrives after is disposed of, holding the slot
   * until it is torn down. (A lease abandoned at the job deadline, which
   * ends the job, may still boot a VM, which the provider disposes of.)
   */
  async take(signal?: AbortSignal): Promise<{ vm: Vm; reused: boolean }> {
    if (this.#closed) throw new Error("the job's VMs are closed");
    const kept = this.#idle;
    this.#idle = undefined;
    if (kept !== undefined) return { vm: kept, reused: true };
    const free = await this.#slot.take(signal);
    const leased = this.#options.leases.lease(this.#options.vmOptions).then((vm) => {
      this.#vms.add(vm);
      const gone = () => this.#vms.delete(vm);
      void vm.exited.then(gone, gone);
      if (this.#closed) vm.dispose();
      return vm;
    });
    // A failed teardown is reported where the VM was stopped, or by the provider.
    free(leased.then((vm) => vm.exited));
    const vm = await abortable(leased, signal, (late) => {
      late.dispose();
    });
    // Closed while it booted: the VM is disposed of (above).
    if (this.#isClosed()) throw new Error("the job's VMs are closed");
    return { vm, reused: false };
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

  /** Not narrowed by TypeScript across awaits, unlike reading `#closed` directly. */
  #isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Stops the VM kept for a next test, if there is one, and any other VM
   * still booting or handed out, e.g. one leased for a test that closed
   * meanwhile; resolves once all are torn down, with what the kept one left.
   */
  async close(): Promise<Released | undefined> {
    this.#closed = true;
    const kept = this.#idle;
    this.#idle = undefined;
    const released = kept === undefined ? undefined : await stop(kept);
    for (const vm of this.#vms) vm.dispose();
    await this.#slot.drained();
    return released;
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
