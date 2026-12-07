/**
 * Using a {@link VmProvider} served on the other end of an {@link RpcPeer}.
 */
import { dispatchGraderRequest, type GraderHost, GraderRequest } from "@dp-wasm/protocol";
import type * as z from "zod";

import { RpcClosedError, type RpcPeer } from "../rpc.ts";
import {
  type Artifact,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderRun,
  HOST_EXITED,
  HostLostError,
  leaseUnlessAborted,
  type Outcome,
  type Recycled,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmProvider,
} from "../vm.ts";
import {
  type ArtifactRef,
  CallOutcome,
  CompileOutcomeSchema,
  ExitedEvent,
  GraderBuildOutcome,
  GraderRequestParams,
  GraderRunOutcome,
  LeaseResult,
  LoadOutcome,
  RecycleOutcome,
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
}

/** A {@link VmProvider} whose VMs live on the other end of `peer`. */
export class RemoteVmProvider implements VmProvider {
  readonly #peer: RpcPeer;
  readonly #vms = new Map<number, RemoteVm>();
  /**
   * How VMs ended that aren't registered yet: the other end may report a
   * VM's exit before the reply to its lease arrives, and its exit (with its
   * output) is handed over with it.
   */
  readonly #earlyExits = new Map<number, VmExit>();
  readonly #exportArtifacts: boolean;
  #lost: string | undefined;

  constructor(peer: RpcPeer, options: RemoteVmProviderOptions = {}) {
    this.#peer = peer;
    this.#exportArtifacts = options.exportArtifacts ?? false;
    peer.onEvent("exited", (params) => {
      const event = ExitedEvent.safeParse(params);
      if (!event.success) return;
      const { vmId, exit } = event.data;
      const vm = this.#vms.get(vmId);
      if (vm === undefined) this.#earlyExits.set(vmId, exit);
      else vm.markExited(exit);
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
      const detail = this.lostReason;
      for (const vm of [...this.#vms.values()]) vm.markExited({ reason: "host_lost", detail });
      this.#vms.clear();
      this.#earlyExits.clear();
    });
  }

  /** Why the other end is gone, as reported to its VMs. */
  get lostReason(): string {
    return this.#lost ?? HOST_EXITED;
  }

  /** Records why the other end is about to be closed; its VMs report this. */
  lose(reason: string): void {
    this.#lost ??= reason;
  }

  lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    const leasing = this.#peer.request("lease", { runtime, options }).then(
      (result) => {
        const { vmId } = LeaseResult.parse(result);
        const forget = () => this.#vms.delete(vmId);
        const vm = new RemoteVm(this.#peer, vmId, runtime, forget, this, this.#exportArtifacts);
        this.#vms.set(vmId, vm);
        // Whatever ended it before it got here: an exit reported before the
        // reply, or the channel closing as the reply arrived.
        const early = this.#earlyExits.get(vmId);
        this.#earlyExits.delete(vmId);
        if (early !== undefined) vm.markExited(early);
        else if (this.#peer.closed) vm.markExited({ reason: "host_lost", detail: this.lostReason });
        return vm;
      },
      (error: unknown) => {
        if (!(error instanceof RpcClosedError)) throw error;
        throw new HostLostError({ [options.role]: this.lostReason });
      },
    );
    return leaseUnlessAborted(leasing, signal, options.role);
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
    if (this.#currentExit() !== undefined) return;
    this.#disposing = true;
    const finish = () => {
      this.markExited({ reason: "disposed" });
    };
    // The host sends the exit event (including output) before acknowledging disposal.
    void this.#peer.request("dispose", { vmId: this.#vmId }).then(finish, finish);
  }

  async #request<T>(
    schema: z.ZodType<T>,
    method: string,
    params: object,
  ): Promise<T | VmOperationFailure> {
    const stopped = this.#currentExit();
    if (stopped !== undefined) return exitFailure(stopped);
    try {
      const result = await this.#peer.request(method, { vmId: this.#vmId, ...params });
      const parsed = schema.safeParse(result);
      if (parsed.success) return parsed.data;
      return { ok: false, failure: { kind: "protocol_error", detail: `invalid ${method} reply` } };
    } catch (error) {
      const exit = this.#currentExit();
      if (exit !== undefined) return exitFailure(exit);
      if (error instanceof RpcClosedError) {
        return { ok: false, failure: { kind: "host_lost", detail: this.#provider.lostReason } };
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
      kind: exit.reason === "disposed" ? "crashed" : exit.reason,
      ...detail(exit.detail ?? (exit.reason === "disposed" ? "disposed" : undefined)),
    },
  };
}

function detail(value: string | undefined): { detail?: string } {
  return value === undefined ? {} : { detail: value };
}
