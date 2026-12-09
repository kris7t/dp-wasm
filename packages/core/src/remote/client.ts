/**
 * Using VMs served on the other end of a {@link Channel}: a shell around a
 * {@link HostSession}, which decides everything about them.
 */
import type * as z from "zod";

import { dispatchGraderRequest, type GraderHost, GraderRequest } from "../grader.ts";
import { type Address, Mailbox } from "../mailbox.ts";
import type { Channel } from "../rpc.ts";
import {
  type Artifact,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderRun,
  HostLostError,
  type HostLosses,
  type Outcome,
  type Recycled,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmOwner,
  type VmProvider,
  type VmRole,
} from "../vm.ts";
import {
  HostSession,
  type LeaseFailure,
  type OperationResult,
  type SessionMessage,
  type SessionOptions,
  type SessionTimer,
  type Teardown,
} from "./session.ts";
import {
  type ArtifactRef,
  CallOutcome,
  CompileOutcomeSchema,
  GraderBuildOutcome,
  GraderRunOutcome,
  LoadOutcome,
  RecycleOutcome,
} from "./wire.ts";

export interface RemoteVmProviderOptions extends Partial<Omit<SessionOptions, "graderRequests">> {
  /**
   * Grader requests the other end may have outstanding at once, i.e.
   * whether it runs grader VMs: with 0, any request it sends breaks the
   * protocol, and the other end is lost (see {@link HostSession}).
   * Required, so that each caller decides how far it trusts the other end.
   */
  graderRequests: number;
  /**
   * Whether compiled submissions come back as bytes, which any VM of the
   * runtime can load, rather than as references to bytes the other end
   * keeps, which only its VMs load. Needed where the other end doesn't
   * outlive the VM that compiled them (see `ProcessScope`). Default false.
   */
  exportArtifacts?: boolean;
  /** Receives notable events, such as the other end being killed. */
  log?: (message: string) => void;
  /** Tears the other end down (e.g. kills its process), once it ends. */
  tearDown?: () => void;
}

/** A {@link VmProvider} whose VMs live on the other end of a channel. */
export class RemoteVmProvider implements VmProvider {
  /** Decides everything; read it to see how things stand. */
  readonly session: HostSession<RemoteVm>;
  readonly #post: Address<SessionMessage<RemoteVm>>;
  readonly #role: VmRole;
  readonly #exportArtifacts: boolean;
  readonly #lostHandlers: ((losses: HostLosses) => void)[] = [];
  readonly #operations = new Map<number, (result: OperationResult) => void>();
  #nextOperation = 0;
  readonly #timers = new Map<SessionTimer, ReturnType<typeof setTimeout>>();

  constructor(channel: Channel, options: RemoteVmProviderOptions) {
    const mailbox = new Mailbox();
    this.#role = options.role ?? "student";
    this.#exportArtifacts = options.exportArtifacts ?? false;
    const log = options.log ?? (() => undefined);
    this.session = new HostSession<RemoteVm>(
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
        tearDown: () => options.tearDown?.(),
        leased: (vm) => {
          vm.leasing.resolve(undefined);
        },
        leaseFailed: (vm, failure) => {
          vm.leasing.reject(failure);
        },
        exited: (vm, exit) => {
          vm.markExited(exit);
        },
        lost: (reason) => {
          const losses = { [this.#role]: reason };
          for (const handler of this.#lostHandlers.splice(0)) handler(losses);
        },
        operationDone: (operation, result) => {
          const done = this.#operations.get(operation);
          this.#operations.delete(operation);
          done?.(result);
        },
        request: (id, vm, request) => {
          void this.#serve(id, vm, request);
        },
        startTimer: (timer, ms) => {
          clearTimeout(this.#timers.get(timer));
          const handle = setTimeout(() => {
            this.#timers.delete(timer);
            this.#post({ type: "timeout", timer });
          }, ms);
          // The heartbeat alone doesn't keep a process running.
          if (timer === "heartbeat") (handle as { unref?: () => void }).unref?.();
          this.#timers.set(timer, handle);
        },
        stopTimer: (timer) => {
          clearTimeout(this.#timers.get(timer));
          this.#timers.delete(timer);
        },
        log,
        // The callers' reactions (e.g. `VmScope` closing, which gives up
        // each lease, then disposes of its VMs) run synchronously, outside the
        // mailbox: they are done once the current task is.
        later: (message) => {
          queueMicrotask(() => {
            this.#post(message);
          });
        },
      },
      { ...options, role: this.#role },
    );
    this.#post = mailbox.addressOf(this.session);
    channel.onMessage((message) => {
      this.#post({ type: "received", message });
    });
    channel.onClose(() => {
      this.#post({ type: "ended" });
    });
  }

  /** How a VM still there ends once the channel closes (see {@link HostSession}). */
  get closedExit(): VmExit {
    return this.session.closedExit;
  }

  /** The other end is lost, killed for `reason` (see {@link HostSession}). */
  lose(reason: string): void {
    this.#post({ type: "kill", reason });
  }

  /** The other end is stopped on purpose, not lost. */
  stop(): void {
    this.#post({ type: "stop" });
  }

  /** The other end's process exited. */
  exited(): void {
    this.#post({ type: "exited" });
  }

  /** The other end was torn down (see {@link RemoteVmProviderOptions.tearDown}). */
  torndown(teardown: Teardown): void {
    this.#post({ type: "torndown", teardown });
  }

  /**
   * The VM exists here before it is asked for, and is `owner`'s as it is:
   * whatever becomes of the lease, it ends, with what the other end reports
   * of it, or as lost with the other end. One whose lease fails is disposed
   * of by its owner, which the other end confirms once nothing of it is left.
   */
  async lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    const vm = new RemoteVm(this, runtime, this.#exportArtifacts);
    // Asked for before it is adopted: an owner that disposes of it at once
    // asks the other end to after.
    this.#post({ type: "lease", ref: vm, runtime, options });
    let adopted: Vm;
    try {
      adopted = owner.adopt(vm);
    } catch (error) {
      // Handed over to no one: still this end's to dispose of (which fails
      // its lease, now of no one's concern).
      vm.leasing.promise.catch(() => undefined);
      vm.dispose();
      throw error;
    }
    const { signal } = owner;
    const giveUp = () => {
      this.#post({ type: "giveUp", ref: vm });
    };
    if (signal.aborted) giveUp();
    else signal.addEventListener("abort", giveUp, { once: true });
    try {
      await vm.leasing.promise;
      return adopted;
    } catch (failure) {
      throw leaseError(failure as LeaseFailure, signal, options.role);
    } finally {
      signal.removeEventListener("abort", giveUp);
    }
  }

  /** Calls `handler` once the other end is lost (see {@link HostSession}). */
  onHostLost(handler: (losses: HostLosses) => void): void {
    this.#lostHandlers.push(handler);
  }

  close(): Promise<void> {
    this.#post({ type: "close" });
    return Promise.resolve();
  }

  /** Runs an operation on `vm`. */
  operate(vm: RemoteVm, method: string, params: object): Promise<OperationResult> {
    const operation = this.#nextOperation++;
    const { promise, resolve } = Promise.withResolvers<OperationResult>();
    this.#operations.set(operation, resolve);
    this.#post({ type: "operation", ref: vm, operation, method, params });
    return promise;
  }

  dispose(vm: RemoteVm): void {
    this.#post({ type: "dispose", ref: vm });
  }

  /** Serves a grader request of the other end, to the grader running in `vm`. */
  async #serve(id: number, vm: RemoteVm | undefined, request: unknown): Promise<void> {
    // Not while the session decides: the grader's code may do anything.
    await Promise.resolve();
    let reply: { ok: true; result: unknown } | { ok: false; error: string };
    try {
      const host = vm?.graderHost;
      if (host === undefined) throw new Error("no grader is running in this VM");
      reply = { ok: true, result: await dispatchGraderRequest(host, GraderRequest.parse(request)) };
    } catch (error) {
      reply = { ok: false, error: String(error) };
    }
    this.#post({ type: "answer", id, reply });
  }
}

/** Why a lease failed, as its caller sees it. */
function leaseError(failure: LeaseFailure, signal: AbortSignal, role: VmRole): unknown {
  switch (failure.kind) {
    case "givenUp":
      return signal.reason;
    case "lost":
      return new HostLostError({ [role]: failure.reason });
    case "stopped":
      return new Error("its host was stopped");
    case "refused":
      return new Error(failure.error);
  }
}

class RemoteVm implements Vm {
  readonly runtime: string;
  readonly exited: Promise<VmExit>;
  /** Settles once the lease does: rejects with a {@link LeaseFailure}. */
  readonly leasing = Promise.withResolvers<undefined>();
  graderHost: GraderHost | undefined;
  readonly #provider: RemoteVmProvider;
  readonly #exportArtifacts: boolean;
  readonly #resolveExited: (exit: VmExit) => void;

  constructor(provider: RemoteVmProvider, runtime: string, exportArtifacts: boolean) {
    this.#provider = provider;
    this.runtime = runtime;
    this.#exportArtifacts = exportArtifacts;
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
    const outcome = await this.#request(CompileOutcomeSchema, "compile", {
      source,
      fileName,
      timeoutMs,
      ...(this.#exportArtifacts ? { export: true } : {}),
    });
    if (!outcome.ok || !outcome.value.ok) return outcome;
    const { artifact: compiled, diagnostics } = outcome.value;
    // In the form asked for, like any other reply.
    if (compiled instanceof Uint8Array !== this.#exportArtifacts) {
      return { ok: false, failure: { kind: "protocol_error", detail: "invalid compile reply" } };
    }
    const artifact =
      compiled instanceof Uint8Array ? compiled : new RemoteArtifact(this.#provider, compiled);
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
    if (!(artifact instanceof RemoteArtifact) || artifact.provider !== this.#provider) {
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
    this.#provider.dispose(this);
  }

  async #request<T>(
    schema: z.ZodType<T>,
    method: string,
    params: object,
  ): Promise<T | VmOperationFailure> {
    const result = await this.#provider.operate(this, method, params);
    if (result.ok) {
      const parsed = schema.safeParse(result.result);
      if (parsed.success) return parsed.data;
      return { ok: false, failure: { kind: "protocol_error", detail: `invalid ${method} reply` } };
    }
    if ("exit" in result) return exitFailure(result.exit);
    return { ok: false, failure: { kind: "crashed", detail: String(new Error(result.error)) } };
  }
}

/** A compiled submission kept by the other end of a {@link RemoteVmProvider}. */
class RemoteArtifact implements Artifact {
  readonly provider: RemoteVmProvider;
  readonly artifactId: number;
  readonly byteLength: number;

  constructor(provider: RemoteVmProvider, { artifactId, byteLength }: z.infer<typeof ArtifactRef>) {
    this.provider = provider;
    this.artifactId = artifactId;
    this.byteLength = byteLength;
  }
}

type VmOperationFailure = Extract<Outcome<never>, { ok: false }>;

function exitFailure(exit: VmExit): VmOperationFailure {
  return {
    ok: false,
    failure: {
      kind: exit.reason === "disposed" || exit.reason === "unconfirmed" ? "crashed" : exit.reason,
      ...detail(exit.detail ?? (exit.reason === "disposed" ? "disposed" : undefined)),
    },
  };
}

function detail(value: string | undefined): { detail?: string } {
  return value === undefined ? {} : { detail: value };
}
