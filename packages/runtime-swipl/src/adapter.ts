import {
  Bytes,
  Deadline,
  dispatchGraderRequest,
  ExecutionBudget,
  EXPIRED,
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
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderHost,
  type GraderRun,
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
  loadAssets(): Promise<wire.SwiplWorkerAssets>;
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
    const assets = await this.#options.loadAssets();
    owner.signal.throwIfAborted();
    const vm = new SwiplVm(this.#options, options);
    try {
      const adopted = owner.adopt(vm);
      await vm.boot(assets);
      return adopted;
    } catch (error) {
      vm.dispose();
      throw error;
    }
  }
}

class SwiplVm implements Vm {
  readonly runtime = SWIPL_RUNTIME.id;
  readonly exited: Promise<VmExit>;
  readonly #finish: (exit: VmExit) => void;
  readonly #worker: Worker;
  readonly #peer: RpcPeer;
  readonly #port: MessagePort;
  readonly #output: OutputCapture;
  readonly #options: VmOptions;
  readonly #hooks: SwiplRuntimeOptions;
  #exit: VmExit | undefined;
  #studentBudget: ExecutionBudget | undefined;
  #grader: GraderHost | undefined;

  constructor(hooks: SwiplRuntimeOptions, options: VmOptions) {
    this.#hooks = hooks;
    this.#options = options;
    this.#output = new OutputCapture(options.outputBytes);
    const exit = Promise.withResolvers<VmExit>();
    this.exited = exit.promise;
    this.#finish = exit.resolve;

    this.#worker = new Worker(hooks.workerUrl, { type: "module", name: `swipl-${options.role}` });
    const { port1, port2 } = new MessageChannel();
    this.#port = port2;
    this.#peer = new RpcPeer(messagePortChannel(port1), {
      maxIncomingRequests: options.role === "grader" ? 1 : 0,
      onViolation: (detail) => {
        this.#stop({ reason: "crashed", detail });
      },
    });
    this.#worker.addEventListener("error", (event) => {
      this.#stop({
        reason: "crashed",
        detail: truncate(event.message || "SWI-Prolog worker failed", MAX_TEXT),
      });
    });
    this.#worker.addEventListener("messageerror", () => {
      this.#stop({ reason: "crashed", detail: "Invalid SWI-Prolog worker message." });
    });
    this.#peer.onClose(() => {
      this.#stop({ reason: "crashed", detail: "SWI-Prolog worker disconnected." });
    });
    this.#peer.onEvent("output", (value) => {
      if (this.#exit !== undefined) return;
      const parsed = wire.OutputChunk.safeParse(value);
      if (!parsed.success) {
        this.#stop({ reason: "crashed", detail: "Invalid SWI-Prolog worker output." });
      } else if (!this.#output.write(...parsed.data)) {
        this.#stop({ reason: "output_limit" });
      }
    });
    this.#peer.onEvent("outputLimit", () => {
      this.#stop({ reason: "output_limit" });
    });
    this.#peer.handle("grader", (value) => {
      const request = GraderRequest.safeParse(value);
      const grader = this.#grader;
      if (
        grader === undefined ||
        !request.success ||
        (request.data.type === "call" && request.data.payload.byteLength > options.payloadBytes)
      ) {
        this.#stop({ reason: "crashed", detail: "Invalid SWI-Prolog grader request." });
        throw new Error("Invalid grader request");
      }
      return dispatchGraderRequest(grader, request.data);
    });
  }

  async boot(assets: wire.SwiplWorkerAssets): Promise<void> {
    this.#hooks.workerBooted?.(this.#worker);
    this.#worker.postMessage(this.#port, [this.#port]);
    const result = await this.#request(
      "boot",
      { options: this.#options, assets },
      z.null(),
      30_000,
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
      .map((text) => truncate(text, MAX_TEXT));
    if (!result.value.ok) return { ok: true, value: { ok: false, diagnostics } };
    if (result.value.artifact.byteLength > this.#options.artifactBytes) {
      return {
        ok: true,
        value: { ok: false, diagnostics: ["The compiled submission exceeds the artifact limit."] },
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
    this.#studentBudget = new ExecutionBudget(executionBudgetMs);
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
        Bytes.refine((bytes) => bytes.byteLength <= this.#options.payloadBytes),
      ),
    );
    if (outcome === EXPIRED) this.#stop({ reason: "timeout" });
    return {
      ...(outcome === EXPIRED ? this.#failure() : outcome),
      studentVmMs: this.#exit?.studentVmMs ?? budget.elapsedMs,
    };
  }

  async compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>> {
    const result = await this.#request("compileGrader", code, wire.GraderBuild, timeoutMs);
    if (!result.ok) return result;
    if (!result.value.ok)
      return { ok: true, value: { ok: false, error: truncate(result.value.error, MAX_TEXT) } };
    if (result.value.artifact.byteLength > this.#options.artifactBytes) {
      return {
        ok: true,
        value: { ok: false, error: "The compiled grader exceeds the artifact limit." },
      };
    }
    return result;
  }

  async runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
  ): Promise<Outcome<GraderRun>> {
    this.#grader = host;
    try {
      const result = await this.#request("runGrader", { artifact, test }, wire.Status, timeoutMs);
      return result.ok && !result.value.ok
        ? { ok: true, value: { ok: false, error: truncate(result.value.error, MAX_TEXT) } }
        : result;
    } finally {
      this.#grader = undefined;
    }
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
    const deadline = timeoutMs === undefined ? undefined : new Deadline(timeoutMs);
    try {
      const pending = this.#peer.request(method, params);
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
    this.#peer.close();
    this.#port.close();
    void (async () => {
      try {
        this.#worker.terminate();
        await this.#hooks.workerStopped?.(this.#worker);
        this.#finish(exit);
      } catch (error) {
        this.#finish({ ...exit, reason: "unconfirmed", detail: truncate(String(error), MAX_TEXT) });
      }
    })();
  }
}

function protocolError(detail: string): Outcome<never> {
  return { ok: false, failure: { kind: "protocol_error", detail } };
}
