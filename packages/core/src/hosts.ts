/**
 * Where jobs get the hosts their VMs run on: host processes (see
 * `ProcessPool` in `@dp-wasm/node`), or hosts served in this realm
 * ({@link LocalHosts}). Either way the coordinator talks to a host over a
 * channel, through its session (see `HostSession`).
 */
import { LocalVmProvider } from "./local-provider.ts";
import { serveVmProvider } from "./remote/serve.ts";
import type { SessionOptions, Teardown } from "./remote/session.ts";
import { type Channel, RpcPeer } from "./rpc.ts";
import type { ProcessScope, RuntimeAdapter, VmProvider, VmRole } from "./vm.ts";

/** Where jobs get their hosts. */
export interface Hosts {
  /**
   * Whether each host is a process of its own, as a job's `process`
   * isolation needs: hosts in one realm share it.
   */
  readonly processes: boolean;
  /** The hosts of one job attempt (or of compiling a grader). */
  forJob(): JobHosts;
}

/** The hosts of one job attempt. */
export interface JobHosts {
  /**
   * How long a host may take to start and hand out a VM before it counts as
   * lost and is killed (see `JobVms`); unbounded if not given.
   */
  readonly leaseTimeoutMs?: number | undefined;
  readonly log?: ((message: string) => void) | undefined;
  /**
   * Waits for the job's turn to have hosts, until `signal` aborts; rejects
   * if it can't have one (e.g. its pool closed or failed).
   */
  turn(signal: AbortSignal): Promise<void>;
  /**
   * Starts a host for VMs of `role`: shared by the job's VMs of that role
   * (`job`), or for a single VM (`vm`). Aborting `signal` stops it.
   */
  start(role: VmRole, scope: ProcessScope, signal: AbortSignal): HostStart;
  /**
   * Tears down every host started, and ends the job's turn once they are:
   * resolves once all they held is released; rejects if that can't be
   * confirmed. Called once.
   */
  release(): Promise<void>;
}

export interface HostStart {
  /** Resolves once the host can serve VMs; rejects if it didn't start. */
  readonly ready: Promise<StartedHost>;
  /** Settles once the host is torn down (also if it didn't start). */
  readonly gone: Promise<unknown>;
}

/** A host that started: the channel to it, and how its session treats it. */
export interface StartedHost {
  readonly channel: Channel;
  readonly session: Omit<SessionOptions, "role"> & {
    /**
     * Whether compiled submissions come back as bytes, which any VM of the
     * runtime can load, rather than as references to bytes the host keeps,
     * which only its VMs load. Needed where the host doesn't outlive the VM
     * that compiled them (a host of a single VM).
     */
    exportArtifacts?: boolean | undefined;
  };
  /** Connects the host's session, which the host tells what happens to it. */
  attach(session: HostControl): void;
  /** Tears the host down (kills its process), as its session decided. */
  tearDown(): void;
}

/** What a host tells its session (see `HostSession`). */
export interface HostControl {
  /** It is stopped on purpose. */
  stop(): void;
  /** It is lost: killed for `reason`. */
  kill(reason: string): void;
  /** Its process exited. */
  exited(): void;
  torndown(teardown: Teardown): void;
}

export interface LocalHostsOptions {
  /** Runtimes to boot VMs of. */
  adapters?: readonly RuntimeAdapter[];
  /** Or the provider a host serves VMs from (e.g. one wrapping adapters, in tests). */
  provider?: VmProvider;
}

/**
 * Hosts served in the current realm (in Node: VMs in this process's worker
 * threads), over in-memory channels: the coordinator treats them as it does
 * host processes. They share the realm, so they can't give a job `process`
 * isolation.
 */
export class LocalHosts implements Hosts {
  readonly processes = false;
  readonly #provider: VmProvider;

  constructor(options: LocalHostsOptions) {
    this.#provider = options.provider ?? new LocalVmProvider({ adapters: options.adapters ?? [] });
  }

  forJob(): JobHosts {
    const stops: (() => void)[] = [];
    let released = false;
    return {
      turn: () => Promise.resolve(),
      start: (_role, scope, signal) => {
        if (released) {
          const error = new Error("the job's VMs are closed");
          return { ready: Promise.reject(error), gone: Promise.resolve() };
        }
        const host = serveLocally(this.#provider, scope);
        stops.push(host.stop);
        signal.addEventListener("abort", host.stop, { once: true });
        return { ready: Promise.resolve(host.started), gone: host.gone };
      },
      release: () => {
        released = true;
        for (const stop of stops) stop();
        return Promise.resolve();
      },
    };
  }
}

/** Serves `provider` over an in-memory channel. */
function serveLocally(provider: VmProvider, scope: ProcessScope) {
  const [coordinator, host] = memoryChannels();
  serveVmProvider(new RpcPeer(host, { maxIncomingRequests: Infinity }), provider);
  const gone = Promise.withResolvers<undefined>();
  let control: HostControl | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    // Stopped on purpose, which its session learns before its channel closes.
    control?.stop();
    host.close();
    // Gone once its VMs are: nothing of them outlives the channel closing.
    host.onClose(() => {
      control?.torndown({ complete: true });
      gone.resolve(undefined);
    });
  };
  const started: StartedHost = {
    channel: coordinator,
    // Trusted: it is the coordinator's own realm.
    session: {
      graderRequests: Infinity,
      exportArtifacts: scope === "vm",
      singleVm: scope === "vm",
    },
    attach: (session) => {
      control = session;
    },
    tearDown: stop,
  };
  return { started, stop, gone: gone.promise };
}

/**
 * Two ends of a channel in this realm. Messages are passed as they are (not
 * copied), each in a microtask of its own, in order; closing either end
 * delivers what was sent before, then closes both.
 */
export function memoryChannels(): [Channel, Channel] {
  const ends = [0, 1].map(() => ({
    handler: undefined as ((message: unknown) => void) | undefined,
    closeHandlers: [] as (() => void)[],
    closed: false,
    ended: false,
  }));
  const endBoth = () => {
    for (const end of ends) {
      end.closed = true;
      if (end.ended) continue;
      end.ended = true;
      for (const handler of end.closeHandlers.splice(0)) handler();
    }
  };
  return [0, 1].map((index): Channel => {
    const self = ends[index];
    const other = ends[1 - index];
    if (self === undefined || other === undefined) throw new Error("two ends");
    return {
      send: (message) => {
        if (self.closed) throw new Error("channel closed");
        queueMicrotask(() => {
          if (!other.closed) other.handler?.(message);
        });
      },
      onMessage: (handler) => {
        self.handler = handler;
      },
      onClose: (handler) => {
        if (self.ended) handler();
        else self.closeHandlers.push(handler);
      },
      close: () => {
        if (self.closed) return;
        self.closed = true;
        // After what was sent before.
        queueMicrotask(endBoth);
      },
    };
  }) as [Channel, Channel];
}
