import {
  type Artifact,
  type CompileOutcome,
  ExecutionBudget,
  EXPIRED,
  fitOutput,
  type GraderBuild,
  type GraderCode,
  MAX_DIAGNOSTICS,
  MAX_TEXT,
  memoryProblem,
  type GraderRun,
  type Outcome,
  type PlannedTest,
  type Recycled,
  type RuntimeAdapter,
  type RuntimeInfo,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmOutputChunk,
  type VmOwner,
  truncate,
} from "@dp-wasm/core";
import { type GraderHost, Timeout } from "@dp-wasm/protocol";
import * as z from "zod";

import { decodeBase64, toBase64 } from "./base64.ts";
import { handleGraderEvent } from "./grader-bridge.ts";
import {
  loadPopcorn,
  type PopcornClass,
  type PopcornInstance,
  type PopcornResult,
} from "./popcorn-api.ts";

export const RUNTIME_ID = "popcorn";

const MiB = 1024 * 1024;

/** Popcorn takes a VM's maximum memory in whole MiB, from 64 MiB to 2 GiB. */
export const POPCORN_RUNTIME: RuntimeInfo = Object.freeze({
  id: RUNTIME_ID,
  memoryBytes: Object.freeze({ min: 64 * MiB, max: 2048 * MiB, step: MiB }),
});

/** The cooked bundle shipped with this package (`npm run build:bundle`). */
export const defaultBundleUrl = new URL("../bundle/", import.meta.url);

export interface PopcornRuntimeOptions {
  /** Directory of the cooked Popcorn bundle (`index.mjs`, `otp/`, ...); must end with `/`. */
  bundleUrl?: URL;
  /**
   * Resolves once a terminated worker has stopped, with the workers it
   * started (Emscripten's pthreads) and the memory they held: a VM reports
   * its exit only then (see `Vm.exited`), or, if this rejects, that its
   * teardown failed. Browsers can't tell when that is; without it, a VM
   * reports its exit as soon as its worker is terminated.
   */
  workerStopped?: (worker: Worker) => Promise<void>;
  /**
   * Called once a VM has booted, before it runs anything but the runtime's
   * own code (such as compiling a submission). Popcorn starts all of its
   * threads while booting, so a host can refuse the worker any more from
   * then on.
   */
  workerBooted?: (worker: Worker) => void;
}

/**
 * Elixir on Popcorn. Each VM is a full BEAM in its own worker threads; the
 * Elixir side is the `dp_popcorn` application (`elixir/` in this package).
 */
export class PopcornRuntime implements RuntimeAdapter {
  readonly id = RUNTIME_ID;
  readonly #bundleUrl: URL;
  readonly #workers: WorkerHooks;

  constructor(options: PopcornRuntimeOptions = {}) {
    this.#bundleUrl = options.bundleUrl ?? defaultBundleUrl;
    this.#workers = {
      booted: options.workerBooted ?? (() => undefined),
      stopped: options.workerStopped ?? (() => Promise.resolve()),
    };
  }

  /** Rejects memory Popcorn can't enforce exactly, which the assignment should have refused. */
  async boot(options: VmOptions, owner: VmOwner): Promise<Vm> {
    const problem = memoryProblem(POPCORN_RUNTIME, options.memoryBytes);
    if (problem !== undefined) throw new Error(`invalid VM memory: ${problem}`);
    const Popcorn = await loadPopcorn(this.#bundleUrl);
    owner.signal.throwIfAborted();
    const vm = new PopcornVm(Popcorn, options, this.#workers);
    // Its worker runs from here: the owner's from here, or still this
    // one's to dispose of if the owner doesn't take it.
    let adopted: Vm;
    try {
      adopted = owner.adopt(vm);
    } catch (error) {
      // Its boot fails as it stops: of no one's concern any more.
      vm.booted.catch(() => undefined);
      vm.dispose();
      throw error;
    }
    await vm.booted;
    return adopted;
  }
}

/** {@link PopcornRuntimeOptions.workerBooted} and {@link PopcornRuntimeOptions.workerStopped}. */
interface WorkerHooks {
  booted: (worker: Worker) => void;
  stopped: (worker: Worker) => Promise<void>;
}

/** A `PopcornError` as Popcorn's worker serializes it; Popcorn checks `data` by `t`. */
const SerializedError = z.object({ t: z.string(), data: z.unknown() });

/**
 * The messages from a VM's worker that Popcorn may handle, with the payloads
 * its worker sends (see `readWorkerEvent` in its `index.mjs`, and
 * `worker.mjs`). The others serve JS interop, which the sandbox disables
 * (`run_js`, the values it tracks for Elixir, and `await_ready`), and
 * terminal input, which the adapter never sends. An `otp:message` carries
 * what the VM sends, which Popcorn checks as it reads it.
 */
const VmEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("popcorn:boot-vm-ready"), payload: z.object({}) }),
  z.object({ type: z.literal("popcorn:boot-end"), payload: z.object({}) }),
  z.object({ type: z.literal("popcorn:boot-fail"), payload: SerializedError }),
  z.object({
    type: z.literal("popcorn:send-end"),
    payload: z.object({
      id: z.string(),
      result: z.union([
        z.object({ ok: z.literal(true) }),
        z.object({ ok: z.literal(false), error: SerializedError }),
      ]),
    }),
  }),
  z.object({ type: z.literal("otp:stdout"), payload: z.instanceof(Uint8Array) }),
  z.object({ type: z.literal("otp:stderr"), payload: z.instanceof(Uint8Array) }),
  z.object({
    type: z.literal("otp:error"),
    payload: z.object({ kind: z.enum(["abort", "error", "exit"]), data: z.unknown() }),
  }),
  z.object({ type: z.literal("otp:message"), payload: z.unknown() }),
]);
const VM_EVENT_TYPES: ReadonlySet<unknown> = new Set(
  VmEvent.options.map((event) => event.shape.type.value),
);

/** At most this much of anything the VM sends goes into a VM's exit detail. */
const MAX_DETAIL = 1000;

/**
 * The fields of an object from the VM that a description shows: those of
 * Popcorn's errors (`PopcornError` in its `index.mjs`), such as a missing
 * asset's `url` or an exit's `reason` and code (`data`).
 */
const DESCRIBED_FIELDS = [
  "reason",
  "kind",
  "message",
  "url",
  "name",
  "targetName",
  "operation",
  "timeoutMs",
  "data",
];

/** At most this much of each field goes into a description. */
const MAX_FIELD = 200;

/**
 * `data` from the VM as text for a diagnostic, of at most `maxLength`
 * characters, in time and memory independent of its size: a string cut
 * short, a number or boolean as it is, and an object as its
 * {@link DESCRIBED_FIELDS} (one level deep); anything else as what it is.
 */
function describe(data: unknown, maxLength = MAX_DETAIL): string {
  switch (typeof data) {
    case "string":
      return truncate(data, maxLength);
    case "number":
    case "boolean":
    case "undefined":
      return String(data);
    case "object": {
      if (data === null) return "null";
      if (Array.isArray(data)) return "(an array)";
      const fields: string[] = [];
      for (const field of DESCRIBED_FIELDS) {
        if (!Object.hasOwn(data, field)) continue;
        const value: unknown = (data as Record<string, unknown>)[field];
        const nested = typeof value === "object" && value !== null;
        fields.push(`${field}: ${nested ? "(an object)" : describe(value, MAX_FIELD)}`);
      }
      return truncate(fields.length === 0 ? "(an object)" : `{${fields.join(", ")}}`, maxLength);
    }
    default:
      // A BigInt's digits take time to compute; functions and symbols don't clone.
      return `(a ${typeof data})`;
  }
}

/** Popcorn's `maxMemory`, for memory {@link POPCORN_RUNTIME} takes. */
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
const EMULATOR_ARGS = ["-S", "1", "-SDcpu", "1", "-SDio", "1", "-Mea", "min"];

/** Bridge timeouts are a backstop only; the host enforces deadlines by disposing. */
const BRIDGE_SLACK_MS = 5_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const Diagnostics = z.array(z.string());
const CompileReply = z.union([
  z.object({
    ok: z.literal(true),
    artifact: z.string(),
    diagnostics: Diagnostics,
  }),
  z.object({ ok: z.literal(false), diagnostics: Diagnostics }),
]);
const LoadReply = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const CallReply = z.object({ payload: z.string() });
const PlannedTestReply = z
  .object({
    name: z.string(),
    max_score: z.number(),
    required: z.union([z.literal(true), z.number()]).optional(),
    timeout: Timeout.optional(),
    grader_timeout: Timeout.optional(),
  })
  .transform((test): PlannedTest => ({
    name: test.name,
    maxScore: test.max_score,
    ...(test.required === undefined ? {} : { required: test.required }),
    ...(test.timeout === undefined ? {} : { timeoutMs: test.timeout }),
    ...(test.grader_timeout === undefined ? {} : { graderTimeoutMs: test.grader_timeout }),
  }));
const CompileGraderReply = z.union([
  z.object({ ok: z.literal(true), artifact: z.string(), tests: z.array(PlannedTestReply) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const GradeReply: z.ZodType<GraderRun> = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const ResetReply = z.object({ ok: z.boolean() });

class PopcornVm implements Vm {
  readonly runtime = RUNTIME_ID;
  readonly exited: Promise<VmExit>;
  readonly booted: Promise<void>;
  readonly #popcorn: PopcornInstance;
  readonly #output: VmOutputChunk[] = [];
  readonly #outputBytes: number;
  #outputRemaining: number;
  readonly #payloadBytes: number;
  readonly #artifactBytes: number;
  #executionBudget: ExecutionBudget | undefined;
  #exit: VmExit | undefined;
  /** Called once as the VM stops, with how (see {@link #untilStopped}). */
  readonly #stopListeners = new Set<(exit: VmExit) => void>();
  /** Resolves once the VM's worker has stopped, after it was terminated. */
  readonly #stopped: () => Promise<void>;
  #resolveExited!: (exit: VmExit) => void;

  constructor(Popcorn: PopcornClass, options: VmOptions, workers: WorkerHooks) {
    this.#outputBytes = options.outputBytes;
    this.#outputRemaining = options.outputBytes;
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
    this.#stopped = () => workers.stopped(worker);
    // From here on the worker runs: whatever fails stops it.
    this.booted = (async () => {
      this.#filterVmEvents(worker);
      // `Popcorn.init()` would refuse to start without eval, which only the
      // (disabled) JS interop needs; `boot()` skips that check.
      // Stopping the VM fails Popcorn's boot (deinit() settles it), or ends
      // the wait if Popcorn wouldn't.
      const booting = popcorn.boot().then(() => undefined);
      await this.#untilStopped(booting, () => undefined);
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
    const reply = await this.#call(CompileReply, ["compile", source, fileName], timeoutMs);
    if (!reply.ok) return reply;
    // Bounded here, so that the message to the coordinator is.
    const diagnostics = reply.value.diagnostics
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => truncate(d, MAX_TEXT));
    if (!reply.value.ok) return { ok: true, value: { ok: false, diagnostics } };
    const artifact = decodeBase64(reply.value.artifact, this.#artifactBytes);
    switch (artifact.kind) {
      case "too_large": {
        const limit = String(this.#artifactBytes);
        const tooLarge = `The compiled submission exceeds ${limit} bytes.`;
        return { ok: true, value: { ok: false, diagnostics: [tooLarge] } };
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
    const reply = await this.#call(LoadReply, ["load", toBase64(artifact)], timeoutMs);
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
      studentVmMs: this.#exit?.studentVmMs ?? this.#executionBudget?.elapsedMs,
    };
  }

  async #callStudent(payload: Uint8Array): Promise<Outcome<Uint8Array>> {
    if (this.#exit !== undefined) return exitFailure(this.#exit);
    if (this.#executionBudget === undefined) return protocolError("submission is not loaded");

    const request = ["call", toBase64(payload)];
    // The guest receives the payload and Popcorn's bridge backstop. The
    // execution budget and clock stay in the host adapter.
    const result = await this.#executionBudget.run(() => this.#invoke(request));
    if (result === EXPIRED) {
      const exit: VmExit = this.#currentExit() ?? { reason: "timeout" };
      this.#stop(exit);
      return exitFailure(exit);
    }

    const reply = this.#parseReply(CallReply, "call", result);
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
    const request = [
      "compileGrader",
      code.source,
      code.fileName,
      code.include.map((file) => [file.fileName, file.source]),
      (code.compileOnly ?? []).map((file) => [file.fileName, file.source]),
    ];
    const reply = await this.#call(CompileGraderReply, request, timeoutMs);
    if (!reply.ok) return reply;
    if (!reply.value.ok) return { ok: true, value: { ok: false, error: reply.value.error } };
    const artifact = decodeBase64(reply.value.artifact, this.#artifactBytes);
    switch (artifact.kind) {
      case "too_large": {
        const error = `the compiled grader exceeds ${String(this.#artifactBytes)} bytes`;
        return { ok: true, value: { ok: false, error } };
      }
      case "invalid":
        return protocolError("invalid base64");
      case "decoded":
        return {
          ok: true,
          value: { ok: true, artifact: artifact.bytes, tests: reply.value.tests },
        };
    }
  }

  async runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
  ): Promise<Outcome<GraderRun>> {
    // Only grader VMs listen to events: requests from student VMs go nowhere.
    const unsubscribe = this.#popcorn.onEvent((event) => {
      void handleGraderEvent(host, event, this.#payloadBytes).then(async (response) => {
        if (response !== null && this.#exit === undefined) {
          await this.#popcorn.trySend(response.target, response.reply);
        }
      });
    });
    try {
      const request = ["grade", toBase64(artifact), test];
      return await this.#call(GradeReply, request, timeoutMs);
    } finally {
      unsubscribe();
    }
  }

  async recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    let reusable = true;
    if (reset) {
      // See DpPopcorn.Reset.
      const reply = await this.#call(ResetReply, ["reset"], timeoutMs);
      if (!reply.ok) return reply;
      reusable = reply.value.ok;
    } else if (this.#exit !== undefined) {
      return exitFailure(this.#exit);
    }
    const studentVmMs = this.#executionBudget?.elapsedMs;
    this.#executionBudget = undefined;
    const output = this.#output.splice(0);
    this.#outputRemaining = this.#outputBytes;
    return {
      ok: true,
      value: {
        reusable,
        ...(output.length === 0 ? {} : { output }),
        ...(studentVmMs === undefined ? {} : { studentVmMs }),
      },
    };
  }

  dispose(): void {
    this.#stop({ reason: "disposed" });
  }

  async #call<T>(schema: z.ZodType<T>, request: unknown[], timeoutMs: number): Promise<Outcome<T>> {
    if (this.#exit !== undefined) return exitFailure(this.#exit);
    const result = await this.#invoke(request, timeoutMs);
    return this.#parseReply(schema, String(request[0]), result);
  }

  /** Ends when the VM stops, if Popcorn doesn't end it first (see {@link #untilStopped}). */
  #invoke(request: unknown[], timeoutMs = MAX_TIMER_MS): Promise<PopcornResult<unknown>> {
    const bridgeTimeout = Math.min(MAX_TIMER_MS, Math.ceil(timeoutMs) + BRIDGE_SLACK_MS);
    const call = this.#popcorn.tryCall("dp_runner", request, { timeoutMs: bridgeTimeout });
    return this.#untilStopped(call, (exit) => ({
      ok: false,
      error: { message: exit.detail ?? exit.reason },
    }));
  }

  /**
   * Settles as `operation` does, or with what `stopped` makes of how the VM
   * stopped, as soon as it stops, before its worker has: operations end
   * then, also where Popcorn would leave them pending (it forgets a call
   * before it reads the reply, so a reply it fails on ends nothing). It
   * listens for the stop only while `operation` is pending.
   */
  #untilStopped<T>(operation: Promise<T>, stopped: (exit: VmExit) => T): Promise<T> {
    const exit = this.#exit;
    if (exit !== undefined) {
      operation.catch(() => undefined);
      return Promise.resolve(stopped(exit));
    }
    return new Promise<T>((resolve, reject) => {
      const listener = (exit: VmExit) => {
        resolve(stopped(exit));
      };
      this.#stopListeners.add(listener);
      // Settling later than a stop changes nothing, and is observed.
      void operation.then(resolve, reject).finally(() => this.#stopListeners.delete(listener));
    });
  }

  #parseReply<T>(
    schema: z.ZodType<T>,
    operation: string,
    result: PopcornResult<unknown>,
  ): Outcome<T> {
    const exit = this.#currentExit();
    if (exit !== undefined) return exitFailure(exit);
    if (!result.ok) {
      return {
        ok: false,
        failure: { kind: "crashed", detail: result.error.message ?? "call failed" },
      };
    }
    const parsed = schema.safeParse(result.data);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : protocolError(`unexpected ${operation} reply`);
  }

  /**
   * Lets Popcorn handle only the worker's messages that are {@link VmEvent}s,
   * and stops the VM on any other: whatever the VM sends is untrusted, and
   * Popcorn would act on all of them, e.g. evaluate JS for `run_js`. A
   * message it refuses, or any after the VM stopped, goes to no other
   * listener either, such as the one Popcorn adds while booting; nor does a
   * failed boot, which stops the VM here instead. Should
   * Popcorn fail on a message all the same (it checks an `otp:message` as it
   * reads it), the VM stops too.
   */
  #filterVmEvents(worker: Worker): void {
    const handle = this.#popcorn.onWorkerMessage;
    if (typeof handle !== "function") throw new Error("unexpected Popcorn API: no onWorkerMessage");
    worker.removeEventListener("message", handle);
    worker.addEventListener("message", (event: MessageEvent) => {
      if (this.#exit !== undefined) {
        event.stopImmediatePropagation();
        return;
      }
      const data: unknown = event.data;
      const type: unknown = (data as { type?: unknown } | null)?.type;
      const name = typeof type === "string" ? truncate(type, 100) : undefined;
      let refusal: string | undefined;
      if (name === undefined) refusal = "the VM sent a malformed message";
      else if (!VM_EVENT_TYPES.has(type))
        refusal = `the VM sent ${name}, which the sandbox refuses`;
      else if (!VmEvent.safeParse(data).success) refusal = `the VM sent a malformed ${name}`;
      if (refusal !== undefined) {
        event.stopImmediatePropagation();
        this.#stop({ reason: "crashed", detail: refusal });
        return;
      }
      if (type === "popcorn:boot-fail") {
        // Popcorn would check the error's data, and might throw in its boot
        // listener, which this can't contain. Stopping the VM fails the boot
        // all the same: deinit() settles it.
        event.stopImmediatePropagation();
        const { t, data: cause } = (data as { payload: { t: string; data: unknown } }).payload;
        const detail = describe(cause);
        this.#stop({ reason: "crashed", detail: `boot failed: ${truncate(t, 100)}: ${detail}` });
        return;
      }
      try {
        handle(event);
      } catch (error) {
        const reason = describe(error instanceof Error ? error.message : error);
        this.#stop({
          reason: "crashed",
          detail: `Popcorn failed on the VM's ${String(name)}: ${reason}`,
        });
      }
    });
  }

  /** Not narrowed by TypeScript across awaits, unlike reading `#exit` directly. */
  #currentExit(): VmExit | undefined {
    return this.#exit;
  }

  #write(stream: VmOutputChunk[0], chunk: string): void {
    if (this.#exit !== undefined) return;
    const retained = fitOutput(chunk, this.#outputRemaining);
    this.#outputRemaining -= retained.bytes;
    if (retained.text !== "") this.#output.push([stream, retained.text]);
    if (retained.text.length < chunk.length) this.#stop({ reason: "output_limit" });
  }

  /**
   * Stops the VM: at once for its operations, and for {@link exited} once
   * its worker has stopped. Without `deinit`, Popcorn terminates the worker
   * itself.
   */
  #stop(exit: VmExit, deinit = true): void {
    if (this.#exit !== undefined) return;
    const stopped = { ...exit, studentVmMs: this.#executionBudget?.elapsedMs };
    this.#exit = stopped;
    for (const listener of this.#stopListeners) listener(stopped);
    this.#stopListeners.clear();
    if (deinit) {
      try {
        this.#popcorn.deinit();
      } catch {
        // Already stopped.
      }
    }
    const report = this.#output.length === 0 ? stopped : { ...stopped, output: this.#output };
    // A hook that throws, or rejects, may have left the worker running.
    void new Promise<void>((resolve) => {
      resolve(this.#stopped());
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
