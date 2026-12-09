/**
 * Hosts for tests: served in this realm, as `LocalHosts` are, but whose
 * channels a test can intercept (to make a host misbehave), and which
 * record what they started.
 */
import {
  type Channel,
  type HostControl,
  type Hosts,
  type HostStart,
  type JobHosts,
  memoryChannels,
  type ProcessScope,
  RpcPeer,
  serveVmProvider,
  type StartedHost,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";

/** A host a {@link TestHosts} started. */
export interface TestHost {
  readonly role: VmRole;
  readonly scope: ProcessScope;
  /** VMs leased from it. */
  vms: number;
  alive: boolean;
  /** Delivers `message` to the coordinator, as if the host sent it. */
  deliver(message: unknown): void;
  /** Closes the channel from the host's end, as a host process exiting does. */
  hangUp(): void;
  /** Its session, once attached. */
  control: HostControl | undefined;
}

/** A request the coordinator sent. */
export interface Request {
  t: string;
  id: number;
  method: string;
  params: { vmId: number } & Record<string, unknown>;
}

export interface TestHostsOptions {
  /** Whether each host counts as a process of its own. Default true. */
  processes?: boolean;
  /**
   * Sees each message to a host: returns false to drop it. `lease` counts
   * the job's lease requests, from 1.
   */
  toHost?: (message: Request, host: TestHost, lease: number) => boolean;
  /** Sees each message from a host: returns false to drop it. */
  fromHost?: (message: unknown, host: TestHost) => boolean;
  /** Releases a job's hosts once they are stopped (by default, resolves). */
  release?: () => Promise<void>;
}

/** Hosts serving `provider` in this realm, as {@link TestHostsOptions} say. */
export class TestHosts implements Hosts {
  readonly processes: boolean;
  /** Every host started, in order. */
  readonly started: TestHost[] = [];
  /** Job attempts that were released. */
  released = 0;
  readonly #provider: VmProvider;
  readonly #options: TestHostsOptions;

  constructor(provider: VmProvider, options: TestHostsOptions = {}) {
    this.#provider = provider;
    this.#options = options;
    this.processes = options.processes ?? true;
  }

  forJob(): JobHosts {
    const stops: (() => void)[] = [];
    let leases = 0;
    return {
      turn: () => Promise.resolve(),
      start: (role, scope, signal): HostStart => {
        const [coordinator, host] = memoryChannels();
        serveVmProvider(new RpcPeer(host, { maxIncomingRequests: Infinity }), this.#provider);
        const gone = Promise.withResolvers<undefined>();
        const deliver: ((message: unknown) => void)[] = [];
        const test: TestHost = {
          role,
          scope,
          vms: 0,
          alive: true,
          deliver: (message) => {
            for (const handler of deliver) handler(message);
          },
          hangUp: () => {
            host.close();
          },
          control: undefined,
        };
        this.started.push(test);
        const stop = () => {
          if (!test.alive) return;
          test.alive = false;
          test.control?.stop();
          host.close();
          host.onClose(() => {
            test.control?.torndown({ complete: true });
            gone.resolve(undefined);
          });
        };
        stops.push(stop);
        signal.addEventListener("abort", stop, { once: true });
        const channel: Channel = {
          send: (message) => {
            const request = message as Request;
            if (request.t === "req" && request.method === "lease") {
              test.vms++;
              leases++;
            }
            if (this.#options.toHost?.(request, test, leases) === false) return;
            coordinator.send(message);
          },
          onMessage: (handler) => {
            deliver.push(handler);
            coordinator.onMessage((message) => {
              if (this.#options.fromHost?.(message, test) !== false) handler(message);
            });
          },
          onClose: (handler) => {
            coordinator.onClose(handler);
          },
          close: () => {
            coordinator.close();
          },
        };
        const started: StartedHost = {
          channel,
          session: {
            graderRequests: Infinity,
            exportArtifacts: scope === "vm",
            singleVm: scope === "vm",
          },
          attach: (control) => {
            test.control = control;
          },
          tearDown: stop,
        };
        return { ready: Promise.resolve(started), gone: gone.promise };
      },
      release: async () => {
        for (const stop of stops) stop();
        this.released++;
        await this.#options.release?.();
      },
    };
  }
}

/** Hands out the given hosts, one per job attempt. */
export class JobAttempts implements Hosts {
  readonly processes = true;
  readonly #hosts: Hosts[];
  attempts = 0;

  constructor(...hosts: Hosts[]) {
    this.#hosts = hosts;
  }

  forJob(): JobHosts {
    const hosts = this.#hosts.shift();
    if (hosts === undefined) throw new Error("no more job attempts expected");
    this.attempts++;
    return hosts.forJob();
  }
}
