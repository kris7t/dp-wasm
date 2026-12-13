/**
 * The host processes of one job of a process pool, and its turn.
 */
import {
  abortable,
  type Clock,
  type HostLosses,
  type ProcessScope,
  Slot,
  type Vm,
  type VmOptions,
  type VmOwner,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";

import type { JobSandbox } from "./confinement.ts";
import type { HostProcess } from "./host.ts";
import { HostedVm } from "./hosted-vm.ts";

/** What a {@link PoolJob} gets from its pool. */
export interface JobPool {
  clock: Clock;
  /** Waits for a turn until `signal` aborts; the job's sandbox once it has one. */
  turn(signal: AbortSignal): Promise<JobSandbox>;
  /** Ends the job's turn once `hosts` are torn down (see `Pool.#releaseJob`). */
  release(sandbox: JobSandbox, hosts: readonly HostProcess[]): Promise<void>;
  /** Starts a host process, unless the pool is closed or has failed. */
  spawn(role: VmRole, scope: ProcessScope, sandbox: JobSandbox): HostProcess;
  /** Leases a VM from `host`, within the lease timeout. */
  leaseFrom(host: HostProcess, runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm>;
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
  readonly #lostHandlers = new Set<(losses: HostLosses) => void>();
  #phase: JobPhase = { kind: "waiting" };
  /** Host processes not torn down yet. */
  readonly #hosts = new Set<HostProcess>();
  /** The process the job's VMs of a role share, if they do. */
  readonly #shared = new Map<VmRole, HostProcess>();
  /**
   * For a role whose VMs have processes of their own: held from starting a
   * VM's process until it is torn down, and the pool has failed if that
   * can't be confirmed (see `Pool.#spawn`).
   */
  readonly #own: Record<VmRole, Slot> = { student: new Slot(), grader: new Slot() };

  constructor(scopes: Partial<Record<VmRole, ProcessScope>>, pool: JobPool) {
    this.#scopes = scopes;
    this.#pool = pool;
  }

  /**
   * The VM is `owner`'s as soon as the host process's client creates it, as
   * the host's VM ({@link HostedVm}): with a host of its own, it ends once
   * the coordinator has torn that host down, and as `unconfirmed` if that
   * can't be confirmed.
   */
  async lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    const { role } = options;
    const { log } = this.#pool;
    const ownsHost = (this.#scopes[role] ?? "job") === "vm";
    const host = ownsHost
      ? await this.#ownHost(role, owner.signal)
      : await this.#sharedHost(role, owner.signal);
    const hosting: VmOwner = {
      signal: owner.signal,
      adopt: (vm) =>
        owner.adopt(new HostedVm(vm, host, { ownsHost, log, clock: this.#pool.clock })),
    };
    try {
      return await this.#pool.leaseFrom(host, runtime, options, hosting);
    } catch (error) {
      // A host of its own serves only this VM. (If it can't be torn down,
      // the VM, if it got one, ends `unconfirmed`, and the pool fails.)
      if (ownsHost) host.kill();
      throw error;
    }
  }

  onHostLost(handler: (losses: HostLosses) => void): () => void {
    this.#lostHandlers.add(handler);
    return () => {
      this.#lostHandlers.delete(handler);
    };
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
    // Loss between VMs has no lease or VM through which to reach the job.
    // A failed start already rejects the requesting lease.
    void host.ready.then(
      () => {
        host.provider.onHostLost((losses) => {
          for (const handler of this.#lostHandlers) handler(losses);
        });
      },
      () => undefined,
    );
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
