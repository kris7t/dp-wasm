/**
 * Using a {@link VmProvider} served on the other end of an {@link RpcPeer}.
 */
import type * as z from "zod";

import { dispatchGraderRequest, type GraderHost, GraderRequest } from "../grader.ts";
import { RpcClosedError, type RpcPeer } from "../rpc.ts";
import {
  type Artifact,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderRun,
  HOST_EXITED,
  HostLostError,
  type HostLosses,
  type Outcome,
  reasonOf,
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
  type ArtifactRef,
  CallOutcome,
  CompileOutcomeSchema,
  ExitedEvent,
  GraderBuildOutcome,
  GraderRequestParams,
  GraderRunOutcome,
  LoadOutcome,
  RecycleOutcome,
  VmRef,
} from "./wire.ts";

export interface RemoteVmProviderOptions {
  /**
   * Whether the other end may send grader requests, i.e. runs grader VMs.
   * Without, it may send no request at all: one closes `peer` (see
   * {@link RpcPeer}). Default true.
   */
  graderRequests?: boolean;
  /**
   * Whether compiled submissions come back as bytes, which any VM of the
   * runtime can load, rather than as references to bytes the other end
   * keeps, which only its VMs load. Needed where the other end doesn't
   * outlive the VM that compiled them (see `ProcessScope`). Default false.
   */
  exportArtifacts?: boolean;
  /** The role of the VMs the other end runs, as its loss is reported. Default `student`. */
  role?: VmRole;
}

/** A {@link VmProvider} whose VMs live on the other end of `peer`. */
export class RemoteVmProvider implements VmProvider {
  readonly #peer: RpcPeer;
  /**
   * VMs not ended yet, by id: this end picks the id of each before it asks
   * for its lease, so whatever the other end reports of a VM is about one
   * it asked for, or a breach of the protocol.
   */
  readonly #vms = new Map<number, RemoteVm>();
  #nextId = 0;
  readonly #exportArtifacts: boolean;
  /**
   * Why the channel is closing, as this end decided it before closing it:
   * the other end was lost, or is being stopped on purpose. The first
   * recorded wins (see {@link lose} and {@link stop}).
   */
  #ending: { lost: string } | { stopped: true } | undefined;
  readonly #role: VmRole;
  readonly #lostHandlers = new Set<(losses: HostLosses) => void>();
  #lostReported = false;

  constructor(peer: RpcPeer, options: RemoteVmProviderOptions = {}) {
    this.#peer = peer;
    this.#exportArtifacts = options.exportArtifacts ?? false;
    this.#role = options.role ?? "student";
    peer.onEvent("exited", (params) => {
      const event = ExitedEvent.safeParse(params);
      if (event.success) {
        const { vmId, exit } = event.data;
        const vm = this.#vms.get(vmId);
        if (vm !== undefined) {
          vm.markExited(exit);
        } else if (vmId >= this.#nextId) {
          // Not a VM it was asked for (one that ended already may be reported again).
          this.lose("reported a VM it wasn't asked for");
          peer.close();
        }
        return;
      }
      // A report this end can't read tells only that the VM ended somehow:
      // whatever it ran may still run.
      const vmId = VmRef.safeParse(params).data?.vmId;
      const vm = vmId === undefined ? undefined : this.#vms.get(vmId);
      vm?.markExited({ reason: "unconfirmed", detail: "its host's report of its end was invalid" });
      this.lose("sent an invalid report of a VM's end");
      peer.close();
    });
    if (options.graderRequests ?? true) {
      peer.handle("graderRequest", async (params) => {
        const { vmId, request } = GraderRequestParams.parse(params);
        const host = this.#vms.get(vmId)?.graderHost;
        if (host === undefined) throw new Error("no grader is running in this VM");
        return dispatchGraderRequest(host, GraderRequest.parse(request));
      });
    }
    peer.onClose(() => {
      // Recorded when it closes, unless this end decided why before: the
      // VMs and leases still there all see the same cause.
      this.#ending ??= { lost: HOST_EXITED };
      const exit = this.closedExit;
      for (const vm of [...this.#vms.values()]) vm.markExited(exit);
      this.#vms.clear();
      this.#reportLost();
    });
  }

  /** Why the other end is gone, as reported to its VMs. */
  get lostReason(): string {
    return this.#ending !== undefined && "lost" in this.#ending ? this.#ending.lost : HOST_EXITED;
  }

  /**
   * How a VM still there ended once the channel closed: `disposed` if this
   * end stopped the other on purpose (the closing then tells nothing new;
   * that it is gone is for whoever tears it down to confirm), else as lost
   * with it.
   */
  get closedExit(): VmExit {
    return this.#ending !== undefined && "stopped" in this.#ending
      ? { reason: "disposed", detail: "its host was stopped" }
      : { reason: "host_lost", detail: this.lostReason };
  }

  /**
   * Records why the other end is about to be closed; its VMs report this,
   * and so does `onHostLost`, once the caller has closed the channel (so
   * that nothing more is asked of the other end).
   */
  lose(reason: string): void {
    this.#ending ??= { lost: reason };
    queueMicrotask(() => {
      this.#reportLost();
    });
  }

  /** Reports the other end lost, VMs or not, once, if it was. */
  #reportLost(): void {
    if (this.#lostReported || this.#ending === undefined || !("lost" in this.#ending)) return;
    this.#lostReported = true;
    const losses = { [this.#role]: this.#ending.lost };
    for (const handler of this.#lostHandlers) handler(losses);
    this.#lostHandlers.clear();
  }

  /** Records that this end is about to close the channel on purpose, the other end not lost. */
  stop(): void {
    this.#ending ??= { stopped: true };
  }

  /**
   * The VM exists here before it is asked for, and is `owner`'s as it is:
   * whatever becomes of the lease, it ends, with what the other end reports of it,
   * or as lost with the other end. One whose lease fails is disposed of by
   * its owner, which the other end confirms once nothing of it is left.
   */
  async lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    owner.signal.throwIfAborted();
    const vmId = this.#nextId++;
    const forget = () => this.#vms.delete(vmId);
    const vm = new RemoteVm(this.#peer, vmId, runtime, forget, this, this.#exportArtifacts);
    this.#vms.set(vmId, vm);
    if (this.#peer.closed) vm.markExited(this.closedExit);
    // Asked for before it is adopted (nothing is awaited in between): an
    // owner that disposes of it at once asks the other end to after.
    // Give up the RPC itself when the lease is abandoned. The VM's exit
    // remains independent and may be reported before a successful lease.
    const refused = new AbortController();
    const signal = AbortSignal.any([owner.signal, refused.signal]);
    const leasing = this.#peer.request("lease", { vmId, runtime, options }, signal);
    let adopted: Vm;
    try {
      adopted = owner.adopt(vm);
    } catch (error) {
      // Handed over to no one: still this end's to dispose of (which fails
      // its lease, now of no one's concern).
      refused.abort(error);
      leasing.catch(() => undefined);
      vm.dispose();
      throw error;
    }
    try {
      if ((await leasing) !== null) throw new Error("invalid lease reply");
    } catch (error) {
      if (!(error instanceof RpcClosedError)) throw error;
      const exit = this.closedExit;
      if (exit.reason !== "host_lost") throw new Error("its host was stopped", { cause: error });
      throw new HostLostError({ [options.role]: this.lostReason });
    }
    return adopted;
  }

  /** Calls `handler` once the other end is lost: when that is recorded, or the channel closes. */
  onHostLost(handler: (losses: HostLosses) => void): () => void {
    if (this.#lostReported) handler({ [this.#role]: this.lostReason });
    else this.#lostHandlers.add(handler);
    return () => {
      this.#lostHandlers.delete(handler);
    };
  }

  close(): Promise<void> {
    this.#peer.close();
    return Promise.resolve();
  }
}

class RemoteVm implements Vm {
  readonly runtime: string;
  readonly exited: Promise<VmExit>;
  graderHost: GraderHost | undefined;
  readonly #peer: RpcPeer;
  readonly #vmId: number;
  readonly #forget: () => void;
  readonly #provider: RemoteVmProvider;
  readonly #exportArtifacts: boolean;
  readonly #ended = new AbortController();
  #resolveExited!: (exit: VmExit) => void;
  #exit: VmExit | undefined;
  #disposing = false;

  constructor(
    peer: RpcPeer,
    vmId: number,
    runtime: string,
    forget: () => void,
    provider: RemoteVmProvider,
    exportArtifacts: boolean,
  ) {
    this.#peer = peer;
    this.#vmId = vmId;
    this.runtime = runtime;
    this.#forget = forget;
    this.#provider = provider;
    this.#exportArtifacts = exportArtifacts;
    this.exited = new Promise((resolve) => {
      this.#resolveExited = resolve;
    });
  }

  /** Not narrowed by TypeScript across awaits, unlike reading `#exit` directly. */
  #currentExit(): VmExit | undefined {
    return this.#exit ?? (this.#disposing ? { reason: "disposed" } : undefined);
  }

  markExited(exit: VmExit): void {
    if (this.#exit !== undefined) return;
    this.#exit = exit;
    this.#forget();
    this.#resolveExited(exit);
    // The host can stay connected for later tests without ever replying.
    // Unblock callers, including grader requests waiting for a student call.
    this.#ended.abort(new Error("the VM ended"));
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
    modules?: readonly Uint8Array[],
  ): Promise<Outcome<GraderRun>> {
    this.graderHost = host;
    try {
      return await this.#request(GraderRunOutcome, "runGrader", {
        artifact,
        test,
        timeoutMs,
        ...(modules && { modules }),
      });
    } finally {
      this.graderHost = undefined;
    }
  }

  recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    return this.#request(RecycleOutcome, "recycle", { reset, timeoutMs });
  }

  dispose(): void {
    if (this.#currentExit() !== undefined) return;
    this.#disposing = true;
    // The other end reports the VM's exit, with its output, before it
    // confirms that nothing of it is left (if it ever had it).
    void this.#peer.request("dispose", { vmId: this.#vmId }, this.#ended.signal).then(
      (reply) => {
        this.markExited(
          reply === null
            ? { reason: "disposed" }
            : { reason: "unconfirmed", detail: "invalid dispose reply" },
        );
      },
      (error: unknown) => {
        this.markExited(
          error instanceof RpcClosedError
            ? this.#provider.closedExit
            : {
                reason: "unconfirmed",
                detail: `its host didn't dispose of it: ${reasonOf(error)}`,
              },
        );
      },
    );
  }

  async #request<T>(
    schema: z.ZodType<T>,
    method: string,
    params: object,
  ): Promise<T | VmOperationFailure> {
    const stopped = this.#currentExit();
    if (stopped !== undefined) return exitFailure(stopped);
    try {
      const result = await this.#peer.request(
        method,
        { vmId: this.#vmId, ...params },
        this.#ended.signal,
      );
      const parsed = schema.safeParse(result);
      if (parsed.success) return parsed.data;
      return { ok: false, failure: { kind: "protocol_error", detail: `invalid ${method} reply` } };
    } catch (error) {
      const exit = this.#currentExit();
      if (exit !== undefined) return exitFailure(exit);
      if (error instanceof RpcClosedError) {
        return exitFailure(this.#provider.closedExit);
      }
      return { ok: false, failure: { kind: "crashed", detail: String(error) } };
    }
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
