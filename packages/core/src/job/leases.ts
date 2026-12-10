/**
 * The VMs of a job attempt, or of compiling a grader, as the job's code
 * sees them: the shell of a {@link JobVms} core and of the sessions of its
 * hosts (see `HostSession`), which decide everything; here, only promises
 * are settled, timers run, and channels carry messages.
 */
import type * as z from "zod";

import { Deadline } from "../deadline.ts";
import { dispatchGraderRequest, type GraderHost, GraderRequest } from "../grader.ts";
import type { HostControl, JobHosts, StartedHost } from "../hosts.ts";
import { type Address, Mailbox } from "../mailbox.ts";
import {
  HostSession,
  type OperationResult,
  type SessionMessage,
  type SessionTimer,
} from "../remote/session.ts";
import {
  type ArtifactRef,
  CallOutcome,
  CompileOutcomeSchema,
  GraderBuildOutcome,
  GraderRunOutcome,
  LoadOutcome,
  RecycleOutcome,
} from "../remote/wire.ts";
import {
  type Artifact,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderRun,
  type Outcome,
  type ProcessScope,
  reasonOf,
  type Recycled,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmRole,
} from "../vm.ts";
import { type Cleanup, JobVms, type JobVmsMessage } from "./job-vms.ts";

export type { Cleanup } from "./job-vms.ts";

/** The job deadline passed while waiting for a VM. */
export class JobExpiredError extends Error {
  override name = "JobExpiredError";
}

/** One lease of the job. */
export interface Lease {
  /** The VM, once it can be used; rejects if it can't, or the lease was given up. */
  readonly vm: Promise<Vm>;
  /** Settles once the lease has settled and its VM, if it got one, has ended. */
  readonly gone: Promise<void>;
}

export interface LeasesOptions {
  /** The job deadline: a lease still waiting for its VM then is given up. */
  deadline?: Deadline | undefined;
  /** Per role: whether the job's VMs share a host (`job`, the default), or each has its own (`vm`). */
  scopes?: Partial<Record<VmRole, ProcessScope>> | undefined;
}

/** What the shell keeps of a lease, to settle its promises. */
interface LeaseShell {
  readonly vm: JobVm;
  readonly settled: PromiseWithResolvers<Vm>;
  readonly gone: PromiseWithResolvers<undefined>;
  /** Undoes what gives the lease up (its signal, its deadline). */
  release: () => void;
}

/** A started host, with its session. */
interface HostShell {
  readonly session: HostSession<number>;
  readonly post: Address<SessionMessage<number>>;
  readonly exportArtifacts: boolean;
}

/**
 * The VMs of one job attempt (or of compiling a grader), from `hosts` (see
 * {@link JobVms}). Close it after the job: closing disposes of the VMs still
 * there, waits until every lease has settled and every VM ended, then
 * releases what they held (tears the hosts down), whatever happened to them,
 * and resolves with what that means for the job.
 */
export class Leases {
  /** Decides everything; read it to see how things stand. */
  readonly core: JobVms;
  readonly #hosts: JobHosts;
  readonly #runtime: string;
  readonly #mailbox = new Mailbox();
  readonly #post: Address<JobVmsMessage>;
  readonly #deadline: Deadline | undefined;
  readonly #leases = new Map<number, LeaseShell>();
  #nextLease = 0;
  readonly #started = new Map<number, HostShell>();
  /** Stops a host while it starts. */
  readonly #starting = new Map<number, AbortController>();
  readonly #turn = new AbortController();
  readonly #operations = new Map<number, (result: OperationResult) => void>();
  #nextOperation = 0;
  readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #closed = Promise.withResolvers<Cleanup>();
  #closing = false;

  constructor(hosts: JobHosts, runtime: string, options: LeasesOptions = {}) {
    this.#hosts = hosts;
    this.#runtime = runtime;
    this.#deadline = options.deadline;
    const log = hosts.log ?? (() => undefined);
    this.core = new JobVms(
      {
        askTurn: () => {
          hosts.turn(this.#turn.signal).then(
            () => {
              this.#post({ type: "turnGranted" });
            },
            (error: unknown) => {
              this.#post({ type: "turnFailed", error });
            },
          );
        },
        startHost: (host, role) => {
          this.#startHost(host, role, options.scopes?.[role] ?? "job");
        },
        cancelHost: (host) => {
          this.#starting.get(host)?.abort(new Error("the host was stopped"));
        },
        toHost: (host, message) => {
          this.#started.get(host)?.post(message);
        },
        handedOut: (lease) => {
          const shell = this.#leaseOf(lease);
          shell.release();
          shell.settled.resolve(shell.vm);
        },
        failed: (lease, error) => {
          const shell = this.#leaseOf(lease);
          shell.release();
          shell.settled.reject(error);
        },
        exited: (lease, exit) => {
          this.#leaseOf(lease).vm.markExited(exit);
        },
        gone: (lease) => {
          this.#leaseOf(lease).gone.resolve(undefined);
        },
        release: () => {
          this.#turn.abort(new Error("the job's VMs are closed"));
          hosts.release().then(
            () => {
              this.#post({ type: "released" });
            },
            (error: unknown) => {
              this.#post({ type: "released", error: reasonOf(error) });
            },
          );
        },
        closed: (cleanup) => {
          this.#closed.resolve(cleanup);
        },
        startTimer: (lease, ms) => {
          clearTimeout(this.#timers.get(lease));
          this.#timers.set(
            lease,
            setTimeout(() => {
              this.#timers.delete(lease);
              this.#post({ type: "timeout", lease });
            }, ms),
          );
        },
        stopTimer: (lease) => {
          clearTimeout(this.#timers.get(lease));
          this.#timers.delete(lease);
        },
        log,
      },
      { runtime, scopes: options.scopes, leaseTimeoutMs: hosts.leaseTimeoutMs },
    );
    this.#post = this.#mailbox.addressOf(this.core);
  }

  /** Starts the shared host of `role` ahead of its first lease. */
  prepare(role: VmRole): void {
    this.#post({ type: "prepare", role });
  }

  /**
   * Leases a VM, given up if the job deadline passes first (its `vm` then
   * rejects with {@link JobExpiredError}), or `signal` aborts. Once the job's
   * VMs are closed, leasing is a mistake of the caller: it fails at once.
   */
  lease(options: VmOptions, signal?: AbortSignal): Lease {
    if (this.#closing) {
      const vm = Promise.reject(new Error("the job's VMs are closed"));
      vm.catch(() => undefined);
      return { vm, gone: Promise.resolve() };
    }
    const id = this.#nextLease++;
    const giveUp = (reason: unknown) => {
      this.#post({ type: "giveUp", lease: id, reason });
    };
    const onAbort = () => {
      giveUp(signal?.reason);
    };
    const deadline =
      this.#deadline === undefined
        ? undefined
        : new Deadline(this.#deadline.remaining(), () => {
            giveUp(new JobExpiredError("the job deadline passed while waiting for a VM"));
          });
    const shell: LeaseShell = {
      vm: new JobVm(this, id, this.#runtime),
      settled: Promise.withResolvers<Vm>(),
      gone: Promise.withResolvers<undefined>(),
      release: () => {
        deadline?.cancel();
        signal?.removeEventListener("abort", onAbort);
      },
    };
    // Whoever doesn't wait for it doesn't need to know how it failed.
    shell.settled.promise.catch(() => undefined);
    this.#leases.set(id, shell);
    this.#post({ type: "lease", lease: id, options });
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return { vm: shell.settled.promise, gone: shell.gone.promise };
  }

  /**
   * Throws if no VM of the job may be used any more, kept ones included:
   * once one ended badly (why), or when closing.
   */
  throwIfStopped(): void {
    const stopped = this.core.stopped;
    if (stopped !== undefined) throw stopped;
  }

  /**
   * Disposes of the VMs still there, waits until every lease has settled and
   * every VM ended, then releases what they held, whatever happened to them;
   * resolves with what that means for the job. Never rejects; closing again
   * does the same.
   */
  close(): Promise<Cleanup> {
    if (!this.#closing) {
      this.#closing = true;
      this.#post({ type: "close" });
    }
    return this.#closed.promise;
  }

  /** Runs an operation on the VM of `lease`. */
  operate(lease: number, method: string, params: object): Promise<OperationResult> {
    const operation = this.#nextOperation++;
    const { promise, resolve } = Promise.withResolvers<OperationResult>();
    this.#operations.set(operation, resolve);
    this.#post({ type: "operation", lease, operation, method, params });
    return promise;
  }

  dispose(lease: number): void {
    this.#post({ type: "dispose", lease });
  }

  /** The session of a started host, to see how things stand. */
  session(host: number): HostSession<number> | undefined {
    return this.#started.get(host)?.session;
  }

  /** Whether the VM of `lease` sends compiled submissions as bytes. */
  exportsArtifacts(lease: number): boolean {
    const host = this.core.hostOf(lease);
    return host !== undefined && (this.#started.get(host)?.exportArtifacts ?? false);
  }

  /** The host of the VM of `lease`, which keeps the artifacts it compiles. */
  hostOf(lease: number): number | undefined {
    return this.core.hostOf(lease);
  }

  #leaseOf(id: number): LeaseShell {
    const shell = this.#leases.get(id);
    if (shell === undefined) throw new Error(`no lease ${String(id)}`);
    return shell;
  }

  #startHost(host: number, role: VmRole, scope: ProcessScope): void {
    const controller = new AbortController();
    this.#starting.set(host, controller);
    const start = this.#hosts.start(role, scope, controller.signal);
    start.ready.then(
      (started) => {
        this.#starting.delete(host);
        this.#attach(host, role, started);
        this.#post({ type: "hostStarted", host });
      },
      (error: unknown) => {
        this.#starting.delete(host);
        this.#post({ type: "hostFailed", host, error });
      },
    );
    const gone = () => {
      this.#post({ type: "hostTorndown", host });
    };
    start.gone.then(gone, gone);
  }

  /** Gives a started host its session. */
  #attach(host: number, role: VmRole, started: StartedHost): void {
    const { channel } = started;
    const timers = new Map<SessionTimer, ReturnType<typeof setTimeout>>();
    const log = this.#hosts.log ?? (() => undefined);
    // Posted to once it exists (its timers may start as it is made).
    const made: { session?: HostSession<number> } = {};
    const post: Address<SessionMessage<number>> = (message) => {
      this.#mailbox.post(() => {
        made.session?.receive(message);
      });
    };
    const session = new HostSession<number>(
      {
        send: (message) => {
          try {
            channel.send(message);
            return true;
          } catch {
            return false;
          }
        },
        close: () => {
          channel.close();
        },
        tearDown: () => {
          started.tearDown();
        },
        leased: (lease) => {
          this.#post({ type: "leased", lease });
        },
        leaseFailed: (lease, failure) => {
          this.#post({ type: "leaseFailed", lease, failure });
        },
        exited: (lease, exit) => {
          this.#post({ type: "exited", lease, exit });
        },
        rejected: (rejections) => {
          this.#post({ type: "rejected", rejections });
        },
        lost: (reason) => {
          this.#post({ type: "hostLost", host, reason });
        },
        operationDone: (operation, result) => {
          const done = this.#operations.get(operation);
          this.#operations.delete(operation);
          done?.(result);
        },
        request: (id, lease, request) => {
          void this.#serve(post, id, lease, request);
        },
        startTimer: (timer, ms) => {
          clearTimeout(timers.get(timer));
          const handle = setTimeout(() => {
            timers.delete(timer);
            post({ type: "timeout", timer });
          }, ms);
          // The heartbeat alone doesn't keep a process running.
          if (timer === "heartbeat") (handle as { unref?: () => void }).unref?.();
          timers.set(timer, handle);
        },
        stopTimer: (timer) => {
          clearTimeout(timers.get(timer));
          timers.delete(timer);
        },
        log,
        later: (message) => {
          post(message);
        },
      },
      { ...started.session, role },
    );
    made.session = session;
    this.#started.set(host, {
      session,
      post,
      exportArtifacts: started.session.exportArtifacts ?? false,
    });
    channel.onMessage((message) => {
      post({ type: "received", message });
    });
    channel.onClose(() => {
      post({ type: "ended" });
    });
    const control: HostControl = {
      stop: () => {
        post({ type: "stop" });
      },
      kill: (reason) => {
        post({ type: "kill", reason });
      },
      exited: () => {
        post({ type: "exited" });
      },
      torndown: (teardown) => {
        post({ type: "torndown", teardown });
      },
    };
    started.attach(control);
  }

  /** Serves a grader request of a host, to the grader running in the VM of `lease`. */
  async #serve(
    post: Address<SessionMessage<number>>,
    id: number,
    lease: number | undefined,
    request: unknown,
  ): Promise<void> {
    // Not while the cores decide: the grader's code may do anything.
    await Promise.resolve();
    let reply: { ok: true; result: unknown } | { ok: false; error: string };
    try {
      const host = lease === undefined ? undefined : this.#leases.get(lease)?.vm.graderHost;
      if (host === undefined) throw new Error("no grader is running in this VM");
      reply = { ok: true, result: await dispatchGraderRequest(host, GraderRequest.parse(request)) };
    } catch (error) {
      reply = { ok: false, error: String(error) };
    }
    post({ type: "answer", id, reply });
  }
}

/** A VM of the job, on one of its hosts. */
class JobVm implements Vm {
  readonly runtime: string;
  readonly exited: Promise<VmExit>;
  graderHost: GraderHost | undefined;
  readonly #leases: Leases;
  readonly #lease: number;
  readonly #resolveExited: (exit: VmExit) => void;

  constructor(leases: Leases, lease: number, runtime: string) {
    this.#leases = leases;
    this.#lease = lease;
    this.runtime = runtime;
    const { promise, resolve } = Promise.withResolvers<VmExit>();
    this.exited = promise;
    this.#resolveExited = resolve;
  }

  markExited(exit: VmExit): void {
    this.#resolveExited(exit);
  }

  async compile(
    source: string,
    fileName: string,
    timeoutMs: number,
  ): Promise<Outcome<CompileOutcome>> {
    const exportArtifacts = this.#leases.exportsArtifacts(this.#lease);
    const outcome = await this.#request(CompileOutcomeSchema, "compile", {
      source,
      fileName,
      timeoutMs,
      ...(exportArtifacts ? { export: true } : {}),
    });
    if (!outcome.ok || !outcome.value.ok) return outcome;
    const { artifact: compiled, diagnostics } = outcome.value;
    // In the form asked for, like any other reply.
    if (compiled instanceof Uint8Array !== exportArtifacts) {
      return { ok: false, failure: { kind: "protocol_error", detail: "invalid compile reply" } };
    }
    const artifact =
      compiled instanceof Uint8Array
        ? compiled
        : new HostArtifact(this.#leases, this.#leases.hostOf(this.#lease), compiled);
    return { ok: true, value: { ok: true, artifact, diagnostics } };
  }

  load(
    artifact: Artifact,
    timeoutMs: number,
    executionBudgetMs: number,
  ): Promise<Outcome<undefined>> {
    // Exported bytes are sent along; a reference only works where it is kept.
    if (artifact instanceof Uint8Array) {
      return this.#request(LoadOutcome, "load", { artifact, timeoutMs, executionBudgetMs });
    }
    if (
      !(artifact instanceof HostArtifact) ||
      artifact.leases !== this.#leases ||
      artifact.host !== this.#leases.hostOf(this.#lease)
    ) {
      return Promise.resolve({
        ok: false,
        failure: { kind: "crashed", detail: "the artifact was compiled by another provider" },
      });
    }
    const { artifactId } = artifact;
    return this.#request(LoadOutcome, "load", { artifactId, timeoutMs, executionBudgetMs });
  }

  call(payload: Uint8Array): Promise<VmCallOutcome> {
    return this.#request(CallOutcome, "call", { payload });
  }

  compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>> {
    return this.#request(GraderBuildOutcome, "compileGrader", { code, timeoutMs });
  }

  async runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
  ): Promise<Outcome<GraderRun>> {
    this.graderHost = host;
    try {
      return await this.#request(GraderRunOutcome, "runGrader", { artifact, test, timeoutMs });
    } finally {
      this.graderHost = undefined;
    }
  }

  recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    return this.#request(RecycleOutcome, "recycle", { reset, timeoutMs });
  }

  dispose(): void {
    this.#leases.dispose(this.#lease);
  }

  async #request<T>(
    schema: z.ZodType<T>,
    method: string,
    params: object,
  ): Promise<T | VmOperationFailure> {
    const result = await this.#leases.operate(this.#lease, method, params);
    if (result.ok) {
      const parsed = schema.safeParse(result.result);
      if (parsed.success) return parsed.data;
      return { ok: false, failure: { kind: "protocol_error", detail: `invalid ${method} reply` } };
    }
    if ("exit" in result) return exitFailure(result.exit);
    return { ok: false, failure: { kind: "crashed", detail: String(new Error(result.error)) } };
  }
}

/** A compiled submission kept by the host that compiled it. */
class HostArtifact implements Artifact {
  readonly leases: Leases;
  readonly host: number | undefined;
  readonly artifactId: number;
  readonly byteLength: number;

  constructor(
    leases: Leases,
    host: number | undefined,
    { artifactId, byteLength }: z.infer<typeof ArtifactRef>,
  ) {
    this.leases = leases;
    this.host = host;
    this.artifactId = artifactId;
    this.byteLength = byteLength;
  }
}

type VmOperationFailure = Extract<Outcome<never>, { ok: false }>;

function exitFailure(exit: VmExit): VmOperationFailure {
  const detail = exit.detail ?? (exit.reason === "disposed" ? "disposed" : undefined);
  return {
    ok: false,
    failure: {
      kind: exit.reason === "disposed" || exit.reason === "unconfirmed" ? "crashed" : exit.reason,
      ...(detail === undefined ? {} : { detail }),
    },
  };
}
