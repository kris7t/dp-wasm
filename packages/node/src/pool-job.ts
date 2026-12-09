/**
 * The host processes of one job of a process pool, and its turn.
 */
import {
  type HostStart,
  type JobHosts,
  type ProcessScope,
  type StartedHost,
  type VmRole,
} from "@dp-wasm/core";

import type { JobSandbox } from "./confinement.ts";
import type { HostProcess } from "./host.ts";

/** What a {@link PoolJob} gets from its pool. */
export interface JobPool {
  /** Waits for a turn until `signal` aborts; the job's sandbox once it has one. */
  turn(signal: AbortSignal): Promise<JobSandbox>;
  /** Ends the job's turn once `hosts` are torn down (see `ProcessPool.#releaseJob`). */
  release(sandbox: JobSandbox, hosts: readonly HostProcess[]): Promise<void>;
  /** Starts a host process, unless the pool is closed or has failed. */
  spawn(role: VmRole, scope: ProcessScope, sandbox: JobSandbox): HostProcess;
  leaseTimeoutMs: number;
  log: (message: string) => void;
}

/**
 * The host processes of one job (see `ProcessPool.forJob`), in the sandbox
 * of its turn: the job (`JobVms`) decides which to start, and when; this
 * starts them, and releases them all, and its turn, once the job is done.
 */
export class PoolJob implements JobHosts {
  readonly leaseTimeoutMs: number;
  readonly log: (message: string) => void;
  readonly #pool: JobPool;
  /** The turn asked for, if one was: its sandbox once given. */
  #turn: Promise<JobSandbox> | undefined;
  /** Gives up waiting for the turn once released. */
  readonly #cancel = new AbortController();
  #sandbox: JobSandbox | undefined;
  /** Host processes not torn down yet. */
  readonly #hosts = new Set<HostProcess>();
  #released: Promise<void> | undefined;

  constructor(pool: JobPool) {
    this.#pool = pool;
    this.leaseTimeoutMs = pool.leaseTimeoutMs;
    this.log = pool.log;
  }

  async turn(signal: AbortSignal): Promise<void> {
    if (this.#released !== undefined) throw closed();
    const turn = this.#pool.turn(AbortSignal.any([signal, this.#cancel.signal]));
    this.#turn = turn;
    this.#sandbox = await turn;
  }

  start(role: VmRole, scope: ProcessScope, signal: AbortSignal): HostStart {
    const sandbox = this.#sandbox;
    let host: HostProcess;
    try {
      if (this.#released !== undefined || sandbox === undefined) throw closed();
      host = this.#pool.spawn(role, scope, sandbox);
    } catch (error) {
      const failed = error instanceof Error ? error : new Error(String(error));
      return { ready: Promise.reject(failed), gone: Promise.resolve() };
    }
    this.#hosts.add(host);
    void host.torndown.then(() => this.#hosts.delete(host));
    signal.addEventListener(
      "abort",
      () => {
        host.kill();
      },
      { once: true },
    );
    return { ready: host.ready.then((): StartedHost => host), gone: host.torndown };
  }

  release(): Promise<void> {
    return (this.#released ??= this.#release());
  }

  async #release(): Promise<void> {
    this.#cancel.abort(closed());
    for (const host of this.#hosts) host.kill();
    // Given just before, if at all: the turn's wait was given up.
    const sandbox = await this.#turn?.catch(() => undefined);
    // Without a turn, the job started nothing.
    if (sandbox === undefined) return;
    await this.#pool.release(sandbox, [...this.#hosts]);
  }
}

function closed(): Error {
  return new Error("the job's VMs are closed");
}
