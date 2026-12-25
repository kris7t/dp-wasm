import {
  Bytes,
  Deadline,
  dispatchGraderRequest,
  ExecutionBudget,
  EXPIRED,
  graderArtifactSize,
  GraderRequest,
  MAX_DIAGNOSTICS,
  MAX_TEXT,
  memoryProblem,
  messagePortChannel,
  OutputCapture,
  RpcPeer,
  truncate,
  within,
  type Artifact,
  type Clock,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderHost,
  type GraderRun,
  type LanguageReply,
  type LanguageRequest,
  type Outcome,
  type Recycled,
  type RuntimeAdapter,
  type RuntimeInfo,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmOwner,
} from "@dp-wasm/core";
import * as z from "zod";

import { MAX_PAGES, MIN_PAGES, WASM_PAGE_BYTES } from "./assets.ts";
import * as wire from "./worker-protocol.ts";

export const SWIPL_RUNTIME: RuntimeInfo = Object.freeze({
  id: "swipl",
  memoryBytes: Object.freeze({
    min: MIN_PAGES * WASM_PAGE_BYTES,
    max: MAX_PAGES * WASM_PAGE_BYTES,
    step: WASM_PAGE_BYTES,
  }),
});

export interface SwiplRuntimeOptions {
  workerUrl: URL;
  clock?: Clock;
  loadAssets(role: VmOptions["role"]): Promise<wire.SwiplWorkerAssets>;
  /** Seal workers before any Wasm starts. */
  workerBooted?(worker: Worker): void;
  /** Wait for confirmed worker teardown where the host can observe it. */
  workerStopped?(worker: Worker): Promise<void>;
}

export class SwiplRuntime implements RuntimeAdapter {
  readonly id = SWIPL_RUNTIME.id;
  readonly #options: SwiplRuntimeOptions;

  constructor(options: SwiplRuntimeOptions) {
    this.#options = options;
  }

  async boot(options: VmOptions, owner: VmOwner): Promise<Vm> {
    const problem = memoryProblem(SWIPL_RUNTIME, options.memoryBytes);
    if (problem !== undefined) throw new Error(`invalid VM memory: ${problem}`);
    const assets = await this.#options.loadAssets(options.role);
    owner.signal.throwIfAborted();
    const vm = new SwiplVm(this.#options, options, assets);
    try {
      const adopted = owner.adopt(vm);
      await vm.boot();
      return adopted;
    } catch (error) {
      vm.dispose();
      throw error;
    }
  }
}

/** @internal Use `SwiplRuntime` or `bootSwiplLanguage`. */
export class SwiplVm implements Vm {
  readonly runtime = SWIPL_RUNTIME.id;
  readonly exited: Promise<VmExit>;
  readonly #finish: (exit: VmExit) => void;
  #connection: { worker: Worker; peer: RpcPeer; port: MessagePort } | undefined;
  #workerStopped: Promise<void> | undefined;
  readonly #output: OutputCapture;
  readonly #options: VmOptions;
  readonly #hooks: Omit<SwiplRuntimeOptions, "loadAssets">;
  readonly #assets: wire.SwiplWorkerAssets;
  #exit: VmExit | undefined;
  #studentBudget: ExecutionBudget | undefined;
  #grader: GraderHost | undefined;

  constructor(
    hooks: Omit<SwiplRuntimeOptions, "loadAssets">,
    options: VmOptions,
    assets: wire.SwiplWorkerAssets,
  ) {
    this.#hooks = hooks;
    this.#options = options;
    this.#assets = assets;
    this.#output = new OutputCapture(options.outputBytes);
    const exit = Promise.withResolvers<VmExit>();
    this.exited = exit.promise;
    this.#finish = exit.resolve;
  }

  async boot(timeoutMs = 30_000): Promise<void> {
    if (this.#exit !== undefined || this.#connection !== undefined) {
      throw new Error("SWI-Prolog VM cannot boot");
    }
    const { role, payloadBytes } = this.#options;
    const worker = new Worker(this.#hooks.workerUrl, { type: "module", name: `swipl-${role}` });
    const { port1, port2 } = new MessageChannel();
    const active = () => this.#connection?.worker === worker;
    const stop = (exit: VmExit) => {
      if (active()) this.#stop(exit);
    };
    const peer = new RpcPeer(messagePortChannel(port1), {
      maxIncomingRequests: role === "grader" ? 1 : 0,
      onViolation: (detail) => {
        stop({ reason: "crashed", detail });
      },
    });
    this.#connection = { worker, peer, port: port2 };
    worker.addEventListener("error", (event) => {
      stop({
        reason: "crashed",
        detail: truncate(event.message || "SWI-Prolog worker failed", MAX_TEXT),
      });
    });
    worker.addEventListener("messageerror", () => {
      stop({ reason: "crashed", detail: "Invalid SWI-Prolog worker message." });
    });
    peer.onClose(() => {
      stop({ reason: "crashed", detail: "SWI-Prolog worker disconnected." });
    });
    peer.onEvent("output", (value) => {
      if (!active() || this.#exit !== undefined) return;
      const parsed = wire.OutputChunk.safeParse(value);
      if (!parsed.success) {
        stop({ reason: "crashed", detail: "Invalid SWI-Prolog worker output." });
      } else if (!this.#output.write(...parsed.data)) {
        stop({ reason: "output_limit" });
      }
    });
    peer.onEvent("outputLimit", () => {
      stop({ reason: "output_limit" });
    });
    peer.handle("grader", (value) => {
      const request = GraderRequest.safeParse(value);
      const grader = this.#grader;
      if (
        !active() ||
        grader === undefined ||
        !request.success ||
        (request.data.type === "call" && request.data.payload.byteLength > payloadBytes)
      ) {
        stop({ reason: "crashed", detail: "Invalid SWI-Prolog grader request." });
        throw new Error("Invalid grader request");
      }
      return dispatchGraderRequest(grader, request.data);
    });
    this.#hooks.workerBooted?.(worker);
    worker.postMessage(port2, [port2]);
    const result = await this.#request(
      "boot",
      { options: this.#options, assets: this.#assets },
      z.null(),
      timeoutMs,
    );
    if (!result.ok) throw new Error(result.failure.detail ?? result.failure.kind);
  }

  async compile(
    source: string,
    fileName: string,
    timeoutMs: number,
  ): Promise<Outcome<CompileOutcome>> {
    const result = await this.#request(
      "compile",
      { source, fileName },
      wire.CompileResult,
      timeoutMs,
    );
    if (!result.ok) return result;
    const diagnostics = result.value.diagnostics
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => ({ ...d, message: truncate(d.message, MAX_TEXT) }));
    if (!result.value.ok) return { ok: true, value: { ok: false, diagnostics } };
    if (result.value.artifact.byteLength > this.#options.artifactBytes) {
      return {
        ok: true,
        value: { ok: false, diagnostics: [wire.ARTIFACT_LIMIT] },
      };
    }
    return { ok: true, value: { ...result.value, diagnostics } };
  }

  async load(
    artifact: Artifact,
    timeoutMs: number,
    executionBudgetMs: number,
  ): Promise<Outcome<undefined>> {
    if (!(artifact instanceof Uint8Array) || artifact.byteLength > this.#options.artifactBytes) {
      return protocolError("Invalid SWI-Prolog submission artifact.");
    }
    const result = await this.#request("load", artifact, wire.Status, timeoutMs);
    if (!result.ok) return result;
    if (!result.value.ok)
      return {
        ok: false,
        failure: { kind: "crashed", detail: truncate(result.value.error, MAX_TEXT) },
      };
    this.#studentBudget = new ExecutionBudget(executionBudgetMs, this.#hooks.clock);
    return { ok: true, value: undefined };
  }

  async call(payload: Uint8Array): Promise<VmCallOutcome> {
    const budget = this.#studentBudget;
    if (budget === undefined) return protocolError("SWI-Prolog submission is not loaded.");
    if (payload.byteLength > this.#options.payloadBytes)
      return protocolError("Student call exceeds its limit.");
    const outcome = await budget.run(() =>
      this.#request(
        "call",
        payload,
        Bytes.refine((bytes) => bytes.byteLength <= this.#options.payloadBytes).nullable(),
      ),
    );
    if (outcome === EXPIRED) this.#stop({ reason: "timeout" });
    const studentVmMs = this.#exit?.studentVmMs ?? budget.elapsedMs;
    if (outcome === EXPIRED) return { ...this.#failure(), studentVmMs };
    if (!outcome.ok) return { ...outcome, studentVmMs };
    if (outcome.value === null)
      return { ...protocolError("The reply exceeds the payload limit"), studentVmMs };
    return { ok: true, value: outcome.value, studentVmMs };
  }

  async compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>> {
    const deadline = new Deadline(
      timeoutMs,
      () => {
        this.#stop({ reason: "timeout" });
      },
      this.#hooks.clock,
    );
    try {
      const result = await this.#request(
        "compileGrader",
        code,
        wire.GraderBuild,
        deadline.remaining(),
      );
      if (!result.ok) return result;
      if (!result.value.ok)
        return { ok: true, value: { ok: false, error: truncate(result.value.error, MAX_TEXT) } };
      const { artifact, modules } = result.value;
      if (graderArtifactSize(artifact, modules) > this.#options.artifactBytes) {
        return {
          ok: true,
          value: { ok: false, error: "The compiled grader exceeds the artifact limit." },
        };
      }
      // Release the build worker, including its Wasm memory, before starting
      // the verifier. Both operations share the compilation deadline.
      await this.#releaseWorker();
      if (this.#currentExit() !== undefined) return this.#failure();
      if (deadline.remaining() === 0) {
        this.#stop({ reason: "timeout" });
        return this.#failure();
      }
      await this.boot(deadline.remaining());
      const validation = await this.#request(
        "validateGrader",
        { artifact, modules },
        wire.GraderValidation,
        deadline.remaining(),
      );
      if (!validation.ok) return validation;
      if (!validation.value.ok)
        return {
          ok: true,
          value: { ok: false, error: truncate(validation.value.error, MAX_TEXT) },
        };
      if (JSON.stringify(validation.value.tests) !== JSON.stringify(result.value.tests)) {
        return {
          ok: true,
          value: { ok: false, error: "The compiled grader's test plan does not match the build." },
        };
      }
      return { ok: true, value: { ok: true, artifact, modules, tests: validation.value.tests } };
    } catch (error) {
      this.#stop({ reason: "crashed", detail: truncate(String(error), MAX_TEXT) });
      return this.#failure();
    } finally {
      deadline.cancel();
    }
  }

  async runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
    modules: readonly Uint8Array[] = [],
  ): Promise<Outcome<GraderRun>> {
    this.#grader = host;
    try {
      const result = await this.#request(
        "runGrader",
        { artifact, modules, test },
        wire.Status,
        timeoutMs,
      );
      return result.ok && !result.value.ok
        ? { ok: true, value: { ok: false, error: truncate(result.value.error, MAX_TEXT) } }
        : result;
    } finally {
      this.#grader = undefined;
    }
  }

  /**
   * Answers a request of the editor's, in a VM booted for that. What it
   * prints is dropped, so that it doesn't add up. A check ends once
   * `cancelled`, in shared memory, isn't 0.
   */
  async language(
    request: LanguageRequest,
    timeoutMs: number,
    cancelled?: Int32Array,
  ): Promise<Outcome<LanguageReply>> {
    const params = { request, ...(cancelled && { cancelled }) };
    const reply = await this.#request("language", params, wire.LanguageReplySchema, timeoutMs);
    this.#output.take();
    return reply;
  }

  async recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    if (this.#exit !== undefined) return this.#failure();
    if (!reset) {
      const result = await this.#request("recycle", null, z.null(), timeoutMs);
      if (!result.ok) return result;
    }
    const studentVmMs = this.#studentBudget?.elapsedMs;
    this.#studentBudget = undefined;
    const output = this.#output.take();
    return { ok: true, value: { reusable: !reset, output, studentVmMs } };
  }

  dispose(): void {
    this.#stop({ reason: "disposed" });
  }

  async #request<T>(
    method: string,
    params: unknown,
    schema: z.ZodType<T>,
    timeoutMs?: number,
  ): Promise<Outcome<T>> {
    if (this.#exit !== undefined) return this.#failure();
    const peer = this.#connection?.peer;
    if (peer === undefined) return protocolError("SWI-Prolog worker is not running.");
    const deadline =
      timeoutMs === undefined ? undefined : new Deadline(timeoutMs, undefined, this.#hooks.clock);
    try {
      const pending = peer.request(method, params);
      const reply = await (deadline === undefined ? pending : within(pending, deadline));
      if (reply === EXPIRED || deadline?.remaining() === 0) this.#stop({ reason: "timeout" });
      if (this.#currentExit() !== undefined) return this.#failure();
      const parsed = schema.safeParse(reply);
      if (parsed.success) return { ok: true, value: parsed.data };
      const detail = `Invalid SWI-Prolog ${method} reply.`;
      this.#stop({ reason: "crashed", detail });
      return protocolError(detail);
    } catch (error) {
      this.#stop({ reason: "crashed", detail: truncate(String(error), MAX_TEXT) });
      return this.#failure();
    } finally {
      deadline?.cancel();
    }
  }

  #failure(): Outcome<never> {
    const exit = this.#exit;
    return {
      ok: false,
      failure: {
        kind:
          exit?.reason === "timeout" || exit?.reason === "output_limit" ? exit.reason : "crashed",
        detail: exit?.detail ?? exit?.reason,
      },
    };
  }

  /** The worker can stop while an operation is waiting for its reply. */
  #currentExit(): VmExit | undefined {
    return this.#exit;
  }

  #stop(reason: VmExit): void {
    if (this.#exit !== undefined) return;
    const exit = {
      ...reason,
      studentVmMs: this.#studentBudget?.elapsedMs,
      output: this.#output.take(),
    };
    this.#exit = exit;
    void (async () => {
      try {
        await this.#releaseWorker();
        this.#finish(exit);
      } catch (error) {
        this.#finish({ ...exit, reason: "unconfirmed", detail: truncate(String(error), MAX_TEXT) });
      }
    })();
  }

  #releaseWorker(): Promise<void> {
    const connection = this.#connection;
    if (connection === undefined) return this.#workerStopped ?? Promise.resolve();
    this.#connection = undefined;
    this.#workerStopped = (async () => {
      connection.peer.close();
      connection.port.close();
      connection.worker.terminate();
      await this.#hooks.workerStopped?.(connection.worker);
    })();
    return this.#workerStopped;
  }
}

function protocolError(detail: string): Outcome<never> {
  return { ok: false, failure: { kind: "protocol_error", detail } };
}
