/**
 * The coordinator's side of the host frames (see `host.ts`): the browser's
 * counterpart of a process pool, without its turns, users and cgroups.
 */
import {
  type Clock,
  HostedVm,
  type HostLosses,
  MAX_TEXT,
  maxMessageBytes,
  messagePortChannel,
  type ProcessScope,
  RemoteVmProvider,
  RpcPeer,
  Slot,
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
import { DEFAULT_LIMITS } from "@dp-wasm/model";

import { bootstrapUrl } from "./bootstrap.ts";
import { ENTRIES } from "./files.ts";
import { HOST_CONNECT, HostFailed, HostReady, SandboxFailed } from "./protocol.ts";
import { type SandboxFiles, sandboxUrl, startSandboxFrame } from "./sandbox.ts";

export interface HostFramesOptions {
  /** The files the host frames are given (see `sandbox.ts`). */
  files: SandboxFiles;
  /** The bootstrap URL patterns of each role's host frames (see `bootstrap.ts`); `srcdoc`s without. */
  bootstrap?: Partial<Record<VmRole | "language", string | undefined>>;
  /** Where the (hidden) host frames go; `document.body` by default. */
  container?: HTMLElement;
  /**
   * Largest message accepted from a host frame, per role, and twice that
   * what may wait for one unacknowledged (see `MessagePortChannelOptions`);
   * a host frame that sends more, or doesn't read, is lost. Defaults to what
   * a host keeping to the default limits may send (see `maxMessageBytes`).
   */
  maxMessageBytes?: Record<VmRole, number>;
  /** How long a host frame may take to say it is ready; 30 s by default. */
  startTimeoutMs?: number;
  log?: (message: string) => void;
  clock?: Clock;
}

const HEARTBEAT_MS = 5_000;
/** As for a grader host process (see `host.ts` in `packages/node`). */
const MAX_GRADER_REQUESTS = 16;

/**
 * Host frames for jobs: each job gets frames that no other job uses, one per
 * role, or one per VM for the roles it asks for (see `ProcessScope`), so
 * `process` isolation runs each test in a frame of its own. VMs are leased
 * through {@link forJob} only.
 */
export class HostFrames implements VmProvider {
  readonly #options: Required<HostFramesOptions>;
  readonly #jobs = new Set<FrameJob>();
  #closed = false;

  constructor(options: HostFramesOptions) {
    this.#options = {
      container: document.body,
      bootstrap: {},
      maxMessageBytes: maxMessageBytes(DEFAULT_LIMITS),
      startTimeoutMs: 30_000,
      log: () => undefined,
      clock: systemClock,
      ...options,
    };
  }

  lease(): Promise<Vm> {
    return Promise.reject(new Error("host frames lease VMs for a job only (see forJob)"));
  }

  forJob(scopes: Partial<Record<VmRole, ProcessScope>> = {}): VmProvider {
    const job = new FrameJob(scopes, this.#options, () => this.#jobs.delete(job));
    this.#jobs.add(job);
    if (this.#closed) void job.close();
    return job;
  }

  /** Removes all frames; no more start, also for jobs yet to come. */
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#jobs].map((job) => job.close()));
  }
}

/** The host frames of one job; closing it removes them. */
class FrameJob implements VmProvider {
  readonly #scopes: Partial<Record<VmRole, ProcessScope>>;
  readonly #options: Required<HostFramesOptions>;
  readonly #forget: () => void;
  readonly #lostHandlers = new Set<(losses: HostLosses) => void>();
  readonly #hosts = new Set<HostFrame>();
  readonly #shared = new Map<VmRole, HostFrame>();
  /** For a role whose VMs have frames of their own: held until a VM's frame is gone. */
  readonly #own: Record<VmRole, Slot> = { student: new Slot(), grader: new Slot() };
  #closed: Promise<void> | undefined;

  constructor(
    scopes: Partial<Record<VmRole, ProcessScope>>,
    options: Required<HostFramesOptions>,
    forget: () => void,
  ) {
    this.#scopes = scopes;
    this.#options = options;
    this.#forget = forget;
  }

  async lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    const { role } = options;
    const ownsHost = (this.#scopes[role] ?? "job") === "vm";
    const host = ownsHost ? await this.#ownHost(role, owner.signal) : this.#sharedHost(role);
    const { log, clock } = this.#options;
    const hosting: VmOwner = {
      signal: owner.signal,
      adopt: (vm) => owner.adopt(new HostedVm(vm, host, { ownsHost, log, clock })),
    };
    try {
      return await host.provider.lease(runtime, options, hosting);
    } catch (error) {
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
    this.#closed ??= (async () => {
      for (const host of this.#hosts) host.kill();
      await Promise.all([...this.#hosts].map((host) => host.torndown));
      this.#forget();
    })();
    return this.#closed;
  }

  #start(role: VmRole, scope: ProcessScope): HostFrame {
    if (this.#closed !== undefined) throw new Error("the job's VMs are closed");
    const host = new HostFrame(role, scope, this.#options);
    this.#hosts.add(host);
    // Loss between VMs has no lease or VM through which to reach the job.
    host.provider.onHostLost((losses) => {
      for (const handler of this.#lostHandlers) handler(losses);
    });
    void host.torndown.then(() => this.#hosts.delete(host));
    return host;
  }

  #sharedHost(role: VmRole): HostFrame {
    let host = this.#shared.get(role);
    if (host === undefined) {
      host = this.#start(role, "job");
      this.#shared.set(role, host);
    }
    return host;
  }

  async #ownHost(role: VmRole, signal: AbortSignal): Promise<HostFrame> {
    // Nothing that ran in the role's last VM may run alongside the next.
    const free = await this.#own[role].take(signal);
    let host: HostFrame | undefined;
    try {
      host = this.#start(role, "vm");
      return host;
    } finally {
      free(host?.torndown ?? Promise.resolve());
    }
  }
}

/**
 * One host frame. Its provider exists from the start: requests wait in the
 * port until the frame is ready and gets it. A frame that doesn't start in
 * time, reports that its worker failed, navigates, stops answering
 * heartbeats or breaks the protocol is removed, as lost. (Chromium fires no
 * `close` on the port when the frame goes away, so the heartbeat is what
 * notices a frame lost any other way.)
 */
export class HostFrame implements VmHost {
  readonly role: VmRole;
  readonly provider: RemoteVmProvider;
  readonly torndown: Promise<Teardown>;
  #frame: HTMLIFrameElement | undefined;
  readonly #peer: RpcPeer;
  readonly #options: Required<HostFramesOptions>;
  readonly #resolveTorndown: (teardown: Teardown) => void;
  readonly #onMessage: (event: MessageEvent) => void;
  #cancelTimer: () => void;
  #ended = false;

  constructor(role: VmRole, scope: ProcessScope, options: Required<HostFramesOptions>) {
    this.role = role;
    this.#options = options;
    const { promise, resolve } = Promise.withResolvers<Teardown>();
    this.torndown = promise;
    this.#resolveTorndown = resolve;

    const { port1, port2 } = new MessageChannel();
    // Only grader hosts may send requests: student VMs have nothing to ask.
    const grader = role === "grader";
    const maxBytes = options.maxMessageBytes[role];
    const channel = messagePortChannel(port1, {
      maxMessageBytes: maxBytes,
      maxQueuedBytes: 2 * maxBytes,
      onInvalid: (reason) => {
        this.kill(reason);
      },
    });
    this.#peer = new RpcPeer(channel, {
      maxIncomingRequests: grader ? MAX_GRADER_REQUESTS : 0,
      onViolation: (reason) => {
        this.kill(reason);
      },
    });
    this.provider = new RemoteVmProvider(this.#peer, {
      role,
      graderRequests: grader,
      // A frame for a single VM is gone before the next VM loads what it compiled.
      exportArtifacts: scope === "vm",
    });

    let connected = false;
    let loads = 0;
    this.#onMessage = (event) => {
      const frame = this.#frame;
      if (event.source !== frame?.contentWindow) return;
      if (!connected && HostReady.safeParse(event.data).success) {
        connected = true;
        this.#cancelTimer();
        frame.contentWindow?.postMessage({ type: HOST_CONNECT }, "*", [port2]);
        this.#heartbeat();
        return;
      }
      const failed =
        HostFailed.safeParse(event.data).data ?? SandboxFailed.safeParse(event.data).data;
      if (failed !== undefined)
        this.kill(`its worker failed: ${truncate(failed.detail, MAX_TEXT)}`);
    };
    addEventListener("message", this.#onMessage);
    this.#cancelTimer = options.clock.after(options.startTimeoutMs, () => {
      this.kill(`it didn't start within ${String(options.startTimeoutMs)} ms`);
    });
    const pattern = options.bootstrap[role];
    void startSandboxFrame(options.files, sandboxUrl(ENTRIES.hostFrame), options.container, {
      ...(pattern !== undefined && { url: bootstrapUrl(pattern) }),
      onFailed: (detail) => {
        this.kill(`it couldn't start: ${detail}`);
      },
    }).then(
      (frame) => {
        if (this.#ended) {
          frame.remove();
          return;
        }
        this.#frame = frame;
        // A frame that loads again has navigated, which ends its worker.
        frame.addEventListener("load", () => {
          if (++loads > 1) this.kill("it navigated away");
        });
      },
      (error: unknown) => {
        this.kill(`it couldn't start: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
  }

  /** A request to the host worker other than the provider's (see `LanguageHost`). */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.#peer.request(method, params, signal);
  }

  /**
   * The host worker runs no VM code, only the adapters, so it should always
   * answer; if it doesn't, the frame is removed.
   */
  #heartbeat(): void {
    const { clock } = this.#options;
    this.#cancelTimer = clock.after(HEARTBEAT_MS, () => {
      const cancel = clock.after(HEARTBEAT_MS, () => {
        this.kill("it stopped answering");
      });
      this.#cancelTimer = cancel;
      this.#peer.request("ping", null).then(
        () => {
          cancel();
          if (!this.#ended) this.#heartbeat();
        },
        () => {
          cancel();
        },
      );
    });
  }

  /**
   * Removes the frame, which stops its worker and the workers that started:
   * on purpose without a `reason`, else as lost, which its VMs report. A
   * browser tells no more than that, so the teardown counts as complete.
   */
  kill(reason?: string): void {
    if (this.#ended) return;
    this.#ended = true;
    if (reason !== undefined) {
      this.#options.log(`removed a ${this.role} host frame: ${reason}`);
      this.provider.lose(reason);
    } else {
      this.provider.stop();
    }
    this.#cancelTimer();
    removeEventListener("message", this.#onMessage);
    this.#peer.close();
    this.#frame?.remove();
    this.#resolveTorndown({ complete: true });
  }
}
