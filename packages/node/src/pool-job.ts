/**
 * The host processes of one job of a process pool, and its turn.
 */
import {
  abortable,
  hostName,
  type ProcessScope,
  Slot,
  TeardownError,
  type Vm,
  type VmOptions,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";

import type { JobSandbox } from "./confinement.ts";
import type { HostProcess } from "./host.ts";
import { HostedVm } from "./hosted-vm.ts";

/** What a {@link PoolJob} gets from its pool. */
export interface JobPool {
  /** Waits for a turn until `signal` aborts; the job's sandbox once it has one. */
  turn(signal: AbortSignal): Promise<JobSandbox>;
  /** Ends the job's turn once `hosts` are torn down (see `ProcessPool.#releaseJob`). */
  release(sandbox: JobSandbox, hosts: readonly HostProcess[]): Promise<void>;
  /** Starts a host process, unless the pool is closed or has failed. */
  spawn(role: VmRole, scope: ProcessScope, sandbox: JobSandbox): HostProcess;
  /** Leases a VM from `host`, within the lease timeout. */
  leaseFrom(
    host: HostProcess,
    runtime: string,
    options: VmOptions,
    signal: AbortSignal | undefined,
  ): Promise<Vm>;
  log: (message: string) => void;
}

/**
 * Where a job is (see {@link PoolJob}):
 *
 * - `waiting`: it has asked for no turn yet;
 * - `queued`: waiting for a turn, which closing cancels;
 * - `running`: it has a turn, and the sandbox its processes get their users
 *   and cgroups from;
 * - `closed`: no lease succeeds, and what it held is `released`.
 */
type JobPhase =
  | { kind: "waiting" }
  | { kind: "queued"; turn: Promise<JobSandbox>; cancel: AbortController }
  | { kind: "running"; sandbox: JobSandbox }
  | { kind: "closed"; released: Promise<void> };

/**
 * The host processes of one job (see `ProcessPool.forJob`). It asks for a
 * turn with its first lease (`waiting` to `queued`), and has it once it is
 * `running`; leases that give up waiting leave it queued. Closing it, in any
 * phase, cancels a turn not given yet, kills its processes, and releases
 * its turn once they are torn down; closing again is the same.
 */
export class PoolJob implements VmProvider {
  readonly #scopes: Partial<Record<VmRole, ProcessScope>>;
  readonly #pool: JobPool;
  #phase: JobPhase = { kind: "waiting" };
  /** Host processes not torn down yet. */
  readonly #hosts = new Set<HostProcess>();
  /** The process the job's VMs of a role share, if they do. */
  readonly #shared = new Map<VmRole, HostProcess>();
  /**
   * For a role whose VMs have processes of their own: held from starting a
   * VM's process until it is torn down, and the pool has failed if that
   * can't be confirmed (see `ProcessPool.#spawn`).
   */
  readonly #own: Record<VmRole, Slot> = { student: new Slot(), grader: new Slot() };

  constructor(scopes: Partial<Record<VmRole, ProcessScope>>, pool: JobPool) {
    this.#scopes = scopes;
    this.#pool = pool;
  }

  async lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    const { role } = options;
    const { log } = this.#pool;
    if ((this.#scopes[role] ?? "job") === "job") {
      const host = await this.#sharedHost(role, signal);
      const vm = await this.#pool.leaseFrom(host, runtime, options, signal);
      return new HostedVm(vm, host, { ownsHost: false, log });
    }
    const host = await this.#ownHost(role, signal);
    try {
      const vm = await this.#pool.leaseFrom(host, runtime, options, signal);
      return new HostedVm(vm, host, { ownsHost: true, log });
    } catch (error) {
      // Nothing of a lease that failed may remain (see `VmProvider.lease`).
      host.kill();
      const teardown = await host.torndown;
      if (teardown.complete) throw error;
      const name = hostName(role);
      throw new TeardownError(`the ${name} host process may still run: ${teardown.reason}`, {
        cause: error,
      });
    }
  }

  close(): Promise<void> {
    const phase = this.#phase;
    if (phase.kind === "closed") return phase.released;
    const released = this.#release(phase);
    this.#phase = { kind: "closed", released };
    return released;
  }

  /** The job's sandbox, once it has its turn. */
  async #sandbox(signal: AbortSignal | undefined): Promise<JobSandbox> {
    const phase = this.#phase;
    switch (phase.kind) {
      case "closed":
        throw closed();
      case "running":
        return phase.sandbox;
      case "queued":
        // The phase moves on before this resumes.
        await abortable(phase.turn, signal);
        return this.#sandbox(signal);
      case "waiting": {
        const cancel = new AbortController();
        const queued = { kind: "queued", turn: this.#pool.turn(cancel.signal), cancel } as const;
        this.#phase = queued;
        void queued.turn.then(
          (sandbox) => {
            if (this.#phase === queued) this.#phase = { kind: "running", sandbox };
          },
          () => {
            // E.g. the pool closed: the next lease asks again.
            if (this.#phase === queued) this.#phase = { kind: "waiting" };
          },
        );
        return this.#sandbox(signal);
      }
    }
  }

  /** Starts a host process, unless the job is closed (checked right before). */
  #spawn(role: VmRole, scope: ProcessScope, sandbox: JobSandbox): HostProcess {
    if (this.#phase.kind === "closed") throw closed();
    const host = this.#pool.spawn(role, scope, sandbox);
    this.#hosts.add(host);
    void host.torndown.then(() => this.#hosts.delete(host));
    return host;
  }

  async #sharedHost(role: VmRole, signal: AbortSignal | undefined): Promise<HostProcess> {
    const host = this.#shared.get(role);
    if (host !== undefined) return host;
    const sandbox = await this.#sandbox(signal);
    // Another lease may have started it meanwhile.
    let started = this.#shared.get(role);
    if (started === undefined) {
      started = this.#spawn(role, "job", sandbox);
      this.#shared.set(role, started);
    }
    return started;
  }

  async #ownHost(role: VmRole, signal: AbortSignal | undefined): Promise<HostProcess> {
    const sandbox = await this.#sandbox(signal);
    // Nothing that ran in the role's last VM may run alongside the next.
    const free = await this.#own[role].take(signal);
    let host: HostProcess | undefined;
    try {
      host = this.#spawn(role, "vm", sandbox);
      return host;
    } finally {
      free(host?.torndown ?? Promise.resolve());
    }
  }

  async #release(phase: Exclude<JobPhase, { kind: "closed" }>): Promise<void> {
    for (const host of this.#hosts) host.kill();
    let sandbox: JobSandbox | undefined;
    if (phase.kind === "running") {
      sandbox = phase.sandbox;
    } else if (phase.kind === "queued") {
      phase.cancel.abort(closed());
      // Settles at once: cancelled, or given just before.
      sandbox = await phase.turn.catch(() => undefined);
    }
    // Without a turn, the job started nothing.
    if (sandbox === undefined) return;
    await this.#pool.release(sandbox, [...this.#hosts]);
  }
}

function closed(): Error {
  return new Error("the job's VMs are closed");
}
