/**
 * The coordinator's side of the host workers (see `host.ts`): the browser's
 * counterpart of a process pool, without its turns, users and cgroups.
 */
import {
  HostedVm,
  type HostLosses,
  MAX_TEXT,
  messagePortChannel,
  type ProcessScope,
  RemoteVmProvider,
  RpcPeer,
  systemClock,
  type Teardown,
  truncate,
  type Vm,
  type VmHost,
  type VmOptions,
  type VmOwner,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";

import { ENTRIES } from "./files.ts";
import { watch } from "./heartbeat.ts";
import { sandboxUrl } from "./sandbox.ts";

export interface HostWorkersOptions {
  /**
   * Largest message accepted from a host worker, per role, and twice that
   * what may wait for one unacknowledged (see `MessagePortChannelOptions`);
   * a host worker that sends more, or doesn't read, is lost.
   */
  maxMessageBytes: Record<VmRole, number>;
}

/** As for a grader host process (see `host.ts` in `packages/node`). */
const MAX_GRADER_REQUESTS = 16;

const log = (message: string) => {
  console.warn(message);
};

/**
 * Host workers for jobs: each job gets one per role that no other job uses.
 * VMs are leased through {@link forJob} only.
 */
export class HostWorkers implements VmProvider {
  readonly #options: HostWorkersOptions;

  constructor(options: HostWorkersOptions) {
    this.#options = options;
  }

  lease(): Promise<Vm> {
    return Promise.reject(new Error("host workers lease VMs for a job only (see forJob)"));
  }

  forJob(scopes: Partial<Record<VmRole, ProcessScope>> = {}): VmProvider {
    // Workers of a frame share its process: the caller has to settle for that.
    if (Object.values(scopes).includes("vm"))
      throw new Error("a browser can't run a VM in a process of its own");
    return new JobHosts(this.#options);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** The host workers of one job; closing it stops them. */
class JobHosts implements VmProvider {
  readonly #options: HostWorkersOptions;
  readonly #lostHandlers = new Set<(losses: HostLosses) => void>();
  readonly #hosts = new Map<VmRole, HostWorker>();
  #closed = false;

  constructor(options: HostWorkersOptions) {
    this.#options = options;
  }

  async lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    const host = this.#host(options.role);
    return host.provider.lease(runtime, options, {
      signal: owner.signal,
      adopt: (vm) =>
        owner.adopt(new HostedVm(vm, host, { ownsHost: false, log, clock: systemClock })),
    });
  }

  onHostLost(handler: (losses: HostLosses) => void): () => void {
    this.#lostHandlers.add(handler);
    return () => {
      this.#lostHandlers.delete(handler);
    };
  }

  close(): Promise<void> {
    this.#closed = true;
    for (const host of this.#hosts.values()) host.kill();
    return Promise.resolve();
  }

  #host(role: VmRole): HostWorker {
    if (this.#closed) throw new Error("the job's VMs are closed");
    let host = this.#hosts.get(role);
    if (host === undefined) {
      host = new HostWorker(role, this.#options.maxMessageBytes[role]);
      this.#hosts.set(role, host);
      // Loss between VMs has no lease or VM through which to reach the job.
      host.provider.onHostLost((losses) => {
        for (const handler of this.#lostHandlers) handler(losses);
      });
    }
    return host;
  }
}

/**
 * One host worker. Requests wait in the port until it has loaded. One that
 * doesn't start in time, fails, stops answering heartbeats or breaks the
 * protocol is stopped, as lost.
 */
export class HostWorker implements VmHost {
  readonly role: VmRole;
  readonly provider: RemoteVmProvider;
  readonly torndown: Promise<Teardown>;
  readonly #worker: Worker;
  readonly #peer: RpcPeer;
  readonly #resolveTorndown: (teardown: Teardown) => void;
  readonly #unwatch: () => void;
  #ended = false;

  constructor(role: VmRole, maxMessageBytes: number) {
    this.role = role;
    const { promise, resolve } = Promise.withResolvers<Teardown>();
    this.torndown = promise;
    this.#resolveTorndown = resolve;

    this.#worker = new Worker(sandboxUrl(ENTRIES.hostWorker), {
      type: "module",
      name: `dp-wasm-${role}-host`,
    });
    this.#worker.addEventListener("error", (event) => {
      event.preventDefault();
      this.kill(`it failed: ${truncate(event.message, MAX_TEXT)}`);
    });
    const { port1, port2 } = new MessageChannel();
    this.#worker.postMessage(port2, [port2]);

    const kill = (reason: string) => {
      this.kill(reason);
    };
    // Only grader hosts may send requests: student VMs have nothing to ask.
    const grader = role === "grader";
    const channel = messagePortChannel(port1, {
      maxMessageBytes,
      maxQueuedBytes: 2 * maxMessageBytes,
      onInvalid: kill,
    });
    this.#peer = new RpcPeer(channel, {
      maxIncomingRequests: grader ? MAX_GRADER_REQUESTS : 0,
      onViolation: kill,
    });
    this.provider = new RemoteVmProvider(this.#peer, { role, graderRequests: grader });
    // The host worker runs no VM code, only the adapters, so it should
    // always answer.
    this.#unwatch = watch(this.#peer, systemClock, kill);
  }

  /** A request to the host worker other than the provider's (see `LanguageHost`). */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.#peer.request(method, params, signal);
  }

  /**
   * Stops the host worker, and with it the workers it started: on purpose
   * without a `reason`, else as lost, which its VMs report. A browser tells
   * no more than that, so the teardown counts as complete.
   */
  kill(reason?: string): void {
    if (this.#ended) return;
    this.#ended = true;
    if (reason !== undefined) {
      log(`stopped a ${this.role} host worker: ${reason}`);
      this.provider.lose(reason);
    } else {
      this.provider.stop();
    }
    this.#unwatch();
    this.#peer.close();
    this.#worker.terminate();
    this.#resolveTorndown({ complete: true });
  }
}
