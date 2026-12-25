import {
  type Artifact,
  type CompileOutcome,
  ExecutionBudget,
  EXPIRED,
  type GraderBuild,
  type GraderCode,
  type GraderHost,
  type GraderRun,
  type LanguageReply,
  type LanguageRequest,
  MAX_DIAGNOSTICS,
  MAX_TEXT,
  type Outcome,
  OutputCapture,
  type Recycled,
  truncate,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmOutputChunk,
} from "@dp-wasm/core";

import { decodeBase64 } from "./base64.ts";
import { describe } from "./describe.ts";
import { graderEventHandler } from "./grader-bridge.ts";
import type { PopcornClass, PopcornInstance, PopcornResult } from "./popcorn-api.ts";
import * as runner from "./runner.ts";
import { StopSignal } from "./stop-signal.ts";
import { guardWorker } from "./worker-guard.ts";

export const RUNTIME_ID = "popcorn";

const MiB = 1024 * 1024;

/** Popcorn's `maxMemory`, for memory `POPCORN_RUNTIME` takes. */
function maxMemory(bytes: number): string {
  return `${String(bytes / MiB)}M`;
}

/**
 * Popcorn's default (one scheduler of each kind), with every allocator that
 * can be disabled (`+Mea min`) so that BEAM allocates with `malloc`. Its own
 * allocators take large blocks (process heaps over 512 KiB, for example) from
 * Emscripten's `mmap`, which never gives back a block that was once shrunk:
 * a VM that runs tests one after another runs out of its linear memory.
 */
export const EMULATOR_ARGS = ["-S", "1", "-SDcpu", "1", "-SDio", "1", "-Mea", "min"];

/** Bridge timeouts are a backstop only; the host enforces deadlines by disposing. */
const BRIDGE_SLACK_MS = 5_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `PopcornRuntimeOptions.workerBooted` and `PopcornRuntimeOptions.workerStopped`. */
export interface WorkerHooks {
  booted: (worker: Worker) => void;
  stopped: (worker: Worker) => Promise<void>;
}

/**
 * A BEAM in a Popcorn worker. Its operations are requests to the Elixir
 * side's `dp_runner` server (see `runner.ts`).
 */
export class PopcornVm implements Vm {
  readonly runtime = RUNTIME_ID;
  readonly exited: Promise<VmExit>;
  readonly booted: Promise<void>;
  readonly #popcorn: PopcornInstance;
  readonly #output: OutputCapture;
  readonly #payloadBytes: number;
  readonly #artifactBytes: number;
  #executionBudget: ExecutionBudget | undefined;
  #graderRun = 0;
  readonly #stopSignal = new StopSignal();
  /** Resolves once the VM's worker has stopped, after it was terminated. */
  readonly #workerStopped: () => Promise<void>;
  #resolveExited!: (exit: VmExit) => void;

  constructor(Popcorn: PopcornClass, options: VmOptions, workers: WorkerHooks) {
    this.#output = new OutputCapture(options.outputBytes);
    this.#payloadBytes = options.payloadBytes;
    this.#artifactBytes = options.artifactBytes;
    this.exited = new Promise((resolve) => {
      this.#resolveExited = resolve;
    });
    const memory = maxMemory(options.memoryBytes);
    this.#popcorn = new Popcorn({
      onStdout: (chunk) => {
        this.#write("stdout", chunk);
      },
      onStderr: (chunk) => {
        this.#write("stderr", chunk);
      },
      onError: (event) => {
        const data = describe(event.data).trim();
        // Popcorn shuts the VM down itself after this callback, and asserts
        // that it is still running, so don't call deinit() here.
        this.#stop({ reason: "crashed", detail: `${event.kind}: ${data}` }, false);
      },
      beam: { maxMemory: { desktop: memory, mobile: memory }, emulatorArgs: EMULATOR_ARGS },
    });
    const popcorn = this.#popcorn;
    const worker = popcorn.vmWorker;
    this.#workerStopped = () => workers.stopped(worker);
    // From here on the worker runs: whatever fails stops it.
    this.booted = (async () => {
      guardWorker(popcorn, worker, {
        stopped: () => this.#stopSignal.exit !== undefined,
        crash: (detail) => {
          this.#stop({ reason: "crashed", detail });
        },
      });
      // `Popcorn.init()` would refuse to start without eval, which only the
      // (disabled) JS interop needs; `boot()` skips that check.
      // Stopping the VM fails Popcorn's boot (deinit() settles it), or ends
      // the wait if Popcorn wouldn't.
      const booting = popcorn.boot().then(() => undefined);
      await this.#stopSignal.until(booting, () => undefined);
      if (this.#currentExit() !== undefined) throw new Error("the VM stopped while booting");
      workers.booted(worker);
    })().catch((error: unknown) => {
      // Fails with the reason the VM stopped for, e.g. the worker's cause of
      // a failed boot, rather than Popcorn's "VM exited".
      const exit = this.#currentExit();
      if (exit !== undefined) throw new Error(exit.detail ?? exit.reason, { cause: error });
      this.#stop({ reason: "crashed", detail: `boot failed: ${String(error)}` });
      throw error;
    });
  }

  async compile(
    source: string,
    fileName: string,
    timeoutMs: number,
  ): Promise<Outcome<CompileOutcome>> {
    const reply = await this.#run(runner.compile(source, fileName), timeoutMs);
    if (!reply.ok) return reply;
    // Bounded here, so that the message to the coordinator is.
    const diagnostics = reply.value.diagnostics
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => ({ ...d, message: truncate(d.message, MAX_TEXT) }));
    if (!reply.value.ok) return { ok: true, value: { ok: false, diagnostics } };
    const artifact = decodeBase64(reply.value.artifact, this.#artifactBytes);
    switch (artifact.kind) {
      case "too_large": {
        const limit = String(this.#artifactBytes);
        const message = `The compiled submission exceeds ${limit} bytes.`;
        return { ok: true, value: { ok: false, diagnostics: [{ severity: "error", message }] } };
      }
      case "invalid":
        return protocolError("invalid base64");
      case "decoded":
        return { ok: true, value: { ok: true, artifact: artifact.bytes, diagnostics } };
    }
  }

  async load(
    artifact: Artifact,
    timeoutMs: number,
    executionBudgetMs: number,
  ): Promise<Outcome<undefined>> {
    // Only artifacts compiled by Popcorn VMs (in this realm) are bytes.
    if (!(artifact instanceof Uint8Array)) return protocolError("not a Popcorn artifact");
    const reply = await this.#run(runner.load(artifact), timeoutMs);
    if (!reply.ok) return reply;
    if (!reply.value.ok)
      return { ok: false, failure: { kind: "crashed", detail: reply.value.error } };
    this.#executionBudget = new ExecutionBudget(executionBudgetMs);
    return { ok: true, value: undefined };
  }

  async call(payload: Uint8Array): Promise<VmCallOutcome> {
    const outcome = await this.#callStudent(payload);
    return {
      ...outcome,
      studentVmMs: this.#stopSignal.exit?.studentVmMs ?? this.#executionBudget?.elapsedMs,
    };
  }

  async #callStudent(payload: Uint8Array): Promise<Outcome<Uint8Array>> {
    const stopped = this.#stopSignal.exit;
    if (stopped !== undefined) return exitFailure(stopped);
    if (this.#executionBudget === undefined) return protocolError("submission is not loaded");

    const request = runner.call(payload);
    // The guest receives the payload and Popcorn's bridge backstop. The
    // execution budget and clock stay in the host adapter.
    const result = await this.#executionBudget.run(() => this.#invoke(request.message));
    if (result === EXPIRED) {
      const exit: VmExit = this.#currentExit() ?? { reason: "timeout" };
      this.#stop(exit);
      return exitFailure(exit);
    }

    const reply = this.#parseReply(request, result);
    if (!reply.ok) return reply;
    const decoded = decodeBase64(reply.value.payload, this.#payloadBytes);
    switch (decoded.kind) {
      case "too_large":
        return protocolError(`the reply exceeds ${String(this.#payloadBytes)} bytes`);
      case "invalid":
        return protocolError("invalid base64");
      case "decoded":
        return { ok: true, value: decoded.bytes };
    }
  }

  async compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>> {
    const reply = await this.#run(runner.compileGrader(code), timeoutMs);
    if (!reply.ok) return reply;
    if (!reply.value.ok) return { ok: true, value: { ok: false, error: reply.value.error } };
    // The limit is on the artifact and its modules together.
    let budget = this.#artifactBytes;
    const parts: Uint8Array[] = [];
    for (const base64 of [reply.value.artifact, ...reply.value.modules]) {
      const part = decodeBase64(base64, budget);
      switch (part.kind) {
        case "too_large": {
          const error = `the compiled grader exceeds ${String(this.#artifactBytes)} bytes`;
          return { ok: true, value: { ok: false, error } };
        }
        case "invalid":
          return protocolError("invalid base64");
        case "decoded":
          budget -= part.bytes.byteLength;
          parts.push(part.bytes);
      }
    }
    const [artifact = new Uint8Array(), ...modules] = parts;
    return {
      ok: true,
      value: {
        ok: true,
        artifact,
        ...(modules.length > 0 && { modules }),
        tests: reply.value.tests,
      },
    };
  }

  async runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
    modules: readonly Uint8Array[] = [],
  ): Promise<Outcome<GraderRun>> {
    const run = ++this.#graderRun;
    const handleEvent = graderEventHandler(host, run, this.#payloadBytes);
    // Unsubscribing stops new requests, but an earlier one can still be
    // waiting for the host when this VM starts the next test.
    let active = true;
    const respond = async (event: unknown) => {
      const response = await handleEvent(event);
      if (response === null || !active || this.#stopSignal.exit !== undefined) return;
      const result = await this.#popcorn.trySend(response.target, response.reply);
      if (!result.ok) throw new Error(result.error.message ?? "Popcorn refused the reply");
    };
    const unsubscribe = this.#popcorn.onEvent((event) => {
      if (!active || this.#stopSignal.exit !== undefined) return;
      void respond(event).catch((error: unknown) => {
        if (active)
          this.#stop({ reason: "crashed", detail: `grader reply failed: ${describe(error)}` });
      });
    });
    try {
      return await this.#run(runner.grade(artifact, modules, test, run), timeoutMs);
    } finally {
      active = false;
      unsubscribe();
    }
  }

  async recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    let reusable = true;
    if (reset) {
      const reply = await this.#run(runner.reset(), timeoutMs);
      if (!reply.ok) return reply;
      reusable = reply.value.ok;
    } else {
      const exit = this.#stopSignal.exit;
      if (exit !== undefined) return exitFailure(exit);
    }
    const studentVmMs = this.#executionBudget?.elapsedMs;
    this.#executionBudget = undefined;
    const output = this.#output.take();
    return {
      ok: true,
      value: {
        reusable,
        ...(output.length === 0 ? {} : { output }),
        ...(studentVmMs === undefined ? {} : { studentVmMs }),
      },
    };
  }

  /**
   * Answers a request of the editor's, in a VM of the language bundle. What
   * the student's code prints meanwhile is dropped, so that it doesn't add up.
   */
  async language(request: LanguageRequest, timeoutMs: number): Promise<Outcome<LanguageReply>> {
    const reply = await this.#run(runner.language(request), timeoutMs);
    this.#output.take();
    return reply;
  }

  /** Ends the check of `epoch`, if it still runs. */
  cancelCheck(epoch: number): void {
    // Whether it worked shows in the check's own reply.
    void this.#run(runner.cancelCheck(epoch), MAX_TIMER_MS);
  }

  dispose(): void {
    this.#stop({ reason: "disposed" });
  }

  async #run<T>(request: runner.RunnerRequest<T>, timeoutMs: number): Promise<Outcome<T>> {
    const exit = this.#stopSignal.exit;
    if (exit !== undefined) return exitFailure(exit);
    const result = await this.#invoke(request.message, timeoutMs);
    return this.#parseReply(request, result);
  }

  /** Ends when the VM stops, if Popcorn doesn't end it first (see {@link StopSignal.until}). */
  #invoke(message: readonly unknown[], timeoutMs = MAX_TIMER_MS): Promise<PopcornResult<unknown>> {
    const bridgeTimeout = Math.min(MAX_TIMER_MS, Math.ceil(timeoutMs) + BRIDGE_SLACK_MS);
    const call = this.#popcorn.tryCall("dp_runner", message, { timeoutMs: bridgeTimeout });
    return this.#stopSignal.until(call, (exit) => ({
      ok: false,
      error: { message: exit.detail ?? exit.reason },
    }));
  }

  #parseReply<T>(request: runner.RunnerRequest<T>, result: PopcornResult<unknown>): Outcome<T> {
    const exit = this.#currentExit();
    if (exit !== undefined) return exitFailure(exit);
    if (!result.ok) {
      return {
        ok: false,
        failure: {
          kind: "crashed",
          detail: truncate(result.error.message ?? "call failed", MAX_TEXT),
        },
      };
    }
    const parsed = request.reply.safeParse(result.data);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : protocolError(`unexpected ${request.message[0]} reply`);
  }

  /** Not narrowed by TypeScript across awaits, unlike reading the signal's `exit` directly. */
  #currentExit(): VmExit | undefined {
    return this.#stopSignal.exit;
  }

  #write(stream: VmOutputChunk[0], chunk: string): void {
    if (this.#stopSignal.exit !== undefined) return;
    if (!this.#output.write(stream, chunk)) this.#stop({ reason: "output_limit" });
  }

  /**
   * Stops the VM: at once for its operations, and for {@link exited} once
   * its worker has stopped. Without `deinit`, Popcorn terminates the worker
   * itself.
   */
  #stop(exit: VmExit, deinit = true): void {
    const stopped = { ...exit, studentVmMs: this.#executionBudget?.elapsedMs };
    if (!this.#stopSignal.stop(stopped)) return;
    if (deinit) {
      try {
        this.#popcorn.deinit();
      } catch {
        // Already stopped.
      }
    }
    const output = this.#output.take();
    const report = output.length === 0 ? stopped : { ...stopped, output };
    // A hook that throws, or rejects, may have left the worker running.
    void new Promise<void>((resolve) => {
      resolve(this.#workerStopped());
    }).then(
      () => {
        this.#resolveExited(report);
      },
      (error: unknown) => {
        this.#resolveExited({
          ...report,
          reason: "unconfirmed",
          detail: `its worker may still run: ${error instanceof Error ? error.message : "no reason given"}`,
        });
      },
    );
  }
}

function protocolError(detail: string): {
  ok: false;
  failure: { kind: "protocol_error"; detail: string };
} {
  return { ok: false, failure: { kind: "protocol_error", detail } };
}

function exitFailure(exit: VmExit): Outcome<never> {
  return {
    ok: false,
    failure: {
      kind: exit.reason === "disposed" || exit.reason === "unconfirmed" ? "crashed" : exit.reason,
      detail: exit.detail ?? exit.reason,
    },
  };
}
