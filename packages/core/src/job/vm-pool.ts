/**
 * The VMs a job runs its tests in, of one role: each test's VM is kept for
 * the next test as the isolation mode allows.
 */
import type { IsolationMode } from "@dp-wasm/protocol";

import { Deadline, EXPIRED, within } from "../deadline.ts";
import { Slot } from "../slot.ts";
import { HOST_EXITED, type Vm, type VmExit, type VmOptions, type VmOutputChunk } from "../vm.ts";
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
  #closed = false;

  constructor(options: VmPoolOptions) {
    this.#options = options;
  }

  /**
   * The VM of the previous test, if it was kept (`reused`), or a fresh one,
   * leased once the last VM is torn down. A kept VM may have stopped since:
   * a test that can't use it should {@link release} it (or dispose of it)
   * and take another. Rejects as `Leases.lease` does, also once `signal`
   * aborts: a take abandoned while it waits leases nothing, and one
   * abandoned while leasing holds the slot until nothing of it remains.
   */
  async take(signal?: AbortSignal): Promise<{ vm: Vm; reused: boolean }> {
    if (this.#closed) throw new Error("the job's VMs are closed");
    // A kept VM too: the job may stop (see `Leases`).
    this.#options.leases.throwIfStopped();
    const kept = this.#idle;
    this.#idle = undefined;
    if (kept !== undefined) return { vm: kept, reused: true };
    const free = await this.#slot.take(signal);
    let vm: Vm | undefined;
    try {
      vm = await this.#options.leases.lease(this.#options.vmOptions, signal);
      return { vm, reused: false };
    } finally {
      // A lease that failed left nothing (see `VmProvider.lease`).
      free(vm?.exited ?? Promise.resolve());
    }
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

  /**
   * Stops the VM kept for a next test, if there is one, and resolves with
   * what it left; no VM is taken after. (The job's `Leases` sees to any
   * other VM it leased.)
   */
  async close(): Promise<Released | undefined> {
    this.#closed = true;
    const kept = this.#idle;
    this.#idle = undefined;
    return kept === undefined ? undefined : stop(kept);
  }
}

async function stop(vm: Vm): Promise<Released> {
  const exit = await stopVm(vm);
  return { output: exit.output ?? [], studentVmMs: exit.studentVmMs, exit };
}
