import {
  type BeginTestReply,
  type BeginTestRequest,
  type CallReply,
  type CallRequest,
  clampScore,
  type CompileResult,
  type EndTestReply,
  type EndTestRequest,
  type GraderHost,
  type JobResult,
  type JobStatus,
  type Limits,
  type TestResult,
  type TestStatus,
} from "@dp-wasm/protocol";

import { MAX_DIAGNOSTICS, MAX_LOG, MAX_TEXT } from "./bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "./deadline.ts";
import { fitOutput } from "./output.ts";
import type { GraderCode, Vm, VmExit, VmFailure, VmOutputChunk, VmProvider } from "./vm.ts";

export interface GraderSource extends GraderCode {
  name: string;
}

/** Everything needed to grade one submission. */
export interface JobSpec {
  /** Display name, e.g. the submission's file name or a student id. */
  submission: string;
  source: string;
  /** File name the submission is compiled as. */
  fileName: string;
  maxBytes: number;
  runtime: string;
  limits: Limits;
  /** Run in order, each in a fresh grader VM. */
  graders: GraderSource[];
}

const EXIT_WAIT_MS = 1_000;

/** Grades one submission. Never throws; failures are reported in the result. */
export async function runJob(provider: VmProvider, spec: JobSpec): Promise<JobResult> {
  const started = performance.now();
  const jobDeadline = new Deadline(spec.limits.jobTimeoutMs);
  const tests: TestResult[] = [];
  const log: string[] = [];
  let compileResult: CompileResult = { ok: false, diagnostics: [] };
  let gradingStarted: number | undefined;
  const finish = (status: JobStatus, compile: CompileResult, error?: string): JobResult => {
    const finished = performance.now();
    return {
      submission: spec.submission,
      status,
      ...(error === undefined ? {} : { error }),
      compile,
      ...(log.length === 0 ? {} : { log: truncate(log.join(""), MAX_LOG) }),
      tests,
      score: tests.reduce((sum, t) => sum + t.score, 0),
      maxScore: tests.reduce((sum, t) => sum + t.maxScore, 0),
      studentVmMs: tests.reduce((sum, t) => sum + (t.studentVmMs ?? 0), 0),
      gradingWallMs: gradingStarted === undefined ? 0 : Math.round(finished - gradingStarted),
      durationMs: Math.round(finished - started),
    };
  };

  try {
    // The caller may have read only the first `maxBytes + 1` bytes.
    if (new TextEncoder().encode(spec.source).byteLength > spec.maxBytes) {
      return finish("compile_error", {
        ok: false,
        diagnostics: [`The submission exceeds the limit of ${String(spec.maxBytes)} bytes.`],
      });
    }

    const compiled = await compile(provider, spec, jobDeadline);
    compileResult = compiled.result;
    if (!compiled.ok) return finish("compile_error", compiled.result);

    gradingStarted = performance.now();
    for (const grader of spec.graders) {
      const outcome = await grade(provider, spec, grader, compiled, jobDeadline, tests, log);
      if (outcome.kind === "infrastructure") {
        return finish("infrastructure_error", compiled.result, outcome.error);
      }
      if (outcome.kind === "error") {
        return finish("grader_error", compiled.result, `${grader.name}: ${outcome.error}`);
      }
    }
    return finish("graded", compiled.result);
  } catch (error) {
    return finish("infrastructure_error", compileResult, String(error));
  } finally {
    jobDeadline.cancel();
  }
}

type Compiled =
  { ok: true; result: CompileResult; artifact: Uint8Array } | { ok: false; result: CompileResult };

async function compile(
  provider: VmProvider,
  spec: JobSpec,
  jobDeadline: Deadline,
): Promise<Compiled> {
  const { limits } = spec;
  const vm = await provider.lease(spec.runtime, {
    role: "student",
    memoryBytes: limits.memoryBytes,
    outputBytes: limits.outputBytes,
    payloadBytes: limits.payloadBytes,
  });
  const deadline = new Deadline(Math.min(limits.compileTimeoutMs, jobDeadline.remaining()));
  let outcome;
  let exit;
  try {
    outcome = await within(
      vm.compile(spec.source, spec.fileName, deadline.remaining()),
      deadline,
      jobDeadline,
    );
  } finally {
    deadline.cancel();
    exit = await stopVm(vm);
  }

  const output = studentOutput(exit?.output, limits.outputBytes);
  const failed = (diagnostics: string[]): Compiled => ({
    ok: false,
    result: { ok: false, diagnostics, ...output },
  });
  if (outcome === EXPIRED) {
    return failed([`Compilation timed out after ${String(limits.compileTimeoutMs)} ms.`]);
  }
  if (!outcome.ok) return failed([`Compilation failed: ${describeFailure(outcome.failure)}.`]);
  if (exit?.reason === "output_limit")
    return failed(["Compilation failed: output limit exceeded."]);

  const compiled = outcome.value;
  const diagnostics = compiled.diagnostics
    .slice(0, MAX_DIAGNOSTICS)
    .map((d) => truncate(d, MAX_TEXT));
  if (!compiled.ok) return failed(diagnostics);
  if (compiled.artifact.byteLength > limits.payloadBytes) {
    return failed([`The compiled submission exceeds ${String(limits.payloadBytes)} bytes.`]);
  }
  return {
    ok: true,
    result: { ok: true, diagnostics, ...output },
    artifact: compiled.artifact,
  };
}

async function stopVm(vm: Vm): Promise<VmExit | undefined> {
  vm.dispose();
  const deadline = new Deadline(EXIT_WAIT_MS);
  try {
    const exit = await within(vm.exited, deadline);
    return exit === EXPIRED ? undefined : exit;
  } finally {
    deadline.cancel();
  }
}

function studentOutput(chunks: VmOutputChunk[] = [], limit: number) {
  const streams = { stdout: [] as string[], stderr: [] as string[] };
  let remaining = limit;
  for (const [stream, text] of chunks) {
    const retained = fitOutput(text, remaining);
    if (retained.text !== "") streams[stream].push(retained.text);
    remaining -= retained.bytes;
    if (remaining === 0 || retained.text.length < text.length) break;
  }
  return {
    ...(streams.stdout.length === 0 ? {} : { stdout: streams.stdout.join("") }),
    ...(streams.stderr.length === 0 ? {} : { stderr: streams.stderr.join("") }),
  };
}

type GradeOutcome = { kind: "ok" } | { kind: "error" | "infrastructure"; error: string };

async function grade(
  provider: VmProvider,
  spec: JobSpec,
  grader: GraderSource,
  compiled: { artifact: Uint8Array },
  jobDeadline: Deadline,
  tests: TestResult[],
  log: string[],
): Promise<GradeOutcome> {
  if (jobDeadline.expired) return { kind: "error", error: "grading timed out" };

  const vm = await provider.lease(spec.runtime, {
    role: "grader",
    memoryBytes: spec.limits.graderMemoryBytes,
    outputBytes: MAX_LOG,
    payloadBytes: spec.limits.payloadBytes,
  });
  const session = new TestSession({
    provider,
    spec,
    grader: grader.name,
    artifact: compiled.artifact,
    jobDeadline,
    tests,
  });
  try {
    const run = within(
      vm.runGrader(
        { fileName: grader.fileName, source: grader.source, include: grader.include },
        session,
        jobDeadline.remaining(),
      ),
      jobDeadline,
    );
    const outcome = await Promise.race([run, session.graderTimedOut]);
    const exited = stopVm(vm);
    await session.close(
      outcome === EXPIRED ? "Grading timed out." : "The grader did not end the test.",
    );
    log.push((await exited)?.output?.map(([, text]) => text).join("") ?? "");

    if (session.infrastructureError !== undefined) {
      return { kind: "infrastructure", error: session.infrastructureError };
    }
    if (typeof outcome === "string") return { kind: "error", error: outcome };
    if (outcome === EXPIRED) {
      return {
        kind: "error",
        error: `grading timed out after ${String(spec.limits.jobTimeoutMs)} ms`,
      };
    }
    if (!outcome.ok)
      return { kind: "error", error: `grader VM failed: ${describeFailure(outcome.failure)}` };
    if (!outcome.value.ok) return { kind: "error", error: truncate(outcome.value.error, MAX_TEXT) };
    return { kind: "ok" };
  } finally {
    vm.dispose();
    await session.close("The grader stopped before ending the test.");
  }
}

interface OpenTest {
  id: string;
  name: string;
  maxScore: number;
  started: number;
  calls: number;
  vm: Vm | null;
  ready: boolean;
  executionBudgetMs: number;
  studentVmMs: number;
  graderDeadline: Deadline;
  graderTimeoutMs: number;
  pendingCalls: Promise<void>;
  /** Set when the host decided the outcome (timeout, crash, ...). */
  failure: { status: TestStatus; reply: CallReply; detail: string } | null;
}

interface TestSessionOptions {
  provider: VmProvider;
  spec: JobSpec;
  grader: string;
  artifact: Uint8Array;
  jobDeadline: Deadline;
  /** Results are appended here. */
  tests: TestResult[];
}

/** Serves the grader protocol for one grader run: one open test at a time. */
class TestSession implements GraderHost {
  readonly graderTimedOut: Promise<string>;
  readonly #provider: VmProvider;
  readonly #spec: JobSpec;
  readonly #grader: string;
  readonly #artifact: Uint8Array;
  readonly #jobDeadline: Deadline;
  readonly #tests: TestResult[];
  #open: OpenTest | null = null;
  #recording: Promise<void> | null = null;
  #counter = 0;
  #resolveGraderTimeout!: (detail: string) => void;
  /** Set when the host failed (not the student or the grader); fails the job. */
  infrastructureError: string | undefined;

  constructor(options: TestSessionOptions) {
    this.#provider = options.provider;
    this.#spec = options.spec;
    this.#grader = options.grader;
    this.#artifact = options.artifact;
    this.#jobDeadline = options.jobDeadline;
    this.#tests = options.tests;
    this.graderTimedOut = new Promise((resolve) => {
      this.#resolveGraderTimeout = resolve;
    });
  }

  async beginTest(request: BeginTestRequest): Promise<BeginTestReply> {
    if (this.#jobDeadline.remaining() === 0) return { ok: false, error: "grading timed out" };
    if (this.#open !== null) return { ok: false, error: `test "${this.#open.name}" is still open` };
    if (this.#recording !== null) return { ok: false, error: "the previous test is still closing" };

    const { limits } = this.#spec;
    const graderTimeoutMs = request.graderTimeoutMs ?? limits.graderTimeoutMs;
    const test: OpenTest = {
      id: `${this.#grader}:${String(++this.#counter)}`,
      name: request.name,
      maxScore: request.maxScore,
      started: performance.now(),
      calls: 0,
      vm: null,
      ready: false,
      executionBudgetMs: Math.min(request.timeoutMs ?? limits.testTimeoutMs, limits.testTimeoutMs),
      studentVmMs: 0,
      graderDeadline: new Deadline(graderTimeoutMs, () => {
        this.#expireGrader(test);
      }),
      graderTimeoutMs,
      pendingCalls: Promise.resolve(),
      failure: null,
    };
    this.#open = test;

    let vm: Vm;
    try {
      vm = await this.#provider.lease(this.#spec.runtime, {
        role: "student",
        memoryBytes: limits.memoryBytes,
        outputBytes: limits.outputBytes,
        payloadBytes: limits.payloadBytes,
      });
    } catch (error) {
      if (this.#jobDeadline.remaining() === 0) return { ok: false, error: "grading timed out" };
      this.infrastructureError ??= `leasing a VM failed: ${String(error)}`;
      this.#fail(test, "error", { outcome: "crashed" }, "No VM was available.");
      return { ok: true, testId: test.id };
    }
    if (this.#open !== test || this.#jobDeadline.remaining() === 0) {
      vm.dispose();
      return { ok: false, error: "test closed while leasing a VM" };
    }
    test.vm = vm;
    void vm.exited.then((exit) => {
      if (this.#open === test) this.#onExit(test, exit);
    });

    const loadDeadline = new Deadline(limits.loadTimeoutMs);
    const loaded = await within(
      vm.load(
        this.#artifact,
        Math.min(loadDeadline.remaining(), this.#jobDeadline.remaining()),
        test.executionBudgetMs,
      ),
      loadDeadline,
      this.#jobDeadline,
    ).finally(() => {
      loadDeadline.cancel();
    });
    if (this.#jobDeadline.remaining() === 0) return { ok: false, error: "grading timed out" };
    if (this.#open !== test) return { ok: false, error: "test closed while loading" };
    if (loaded === EXPIRED) {
      this.#fail(test, "timeout", { outcome: "timeout" }, "Loading the submission timed out.");
    } else if (!loaded.ok) {
      this.#fail(
        test,
        "crashed",
        { outcome: "crashed" },
        `Loading the submission failed: ${describeFailure(loaded.failure)}.`,
      );
    } else {
      test.ready = true;
    }
    return { ok: true, testId: test.id };
  }

  async call(request: CallRequest): Promise<CallReply> {
    const test = this.#open;
    if (test?.id !== request.testId) return { outcome: "invalid", error: "no such open test" };
    if (request.payload.byteLength > this.#spec.limits.payloadBytes) {
      return { outcome: "invalid", error: "payload too large" };
    }
    const reply = test.pendingCalls.then(() => this.#callStudent(test, request.payload));
    test.pendingCalls = reply.then(
      () => undefined,
      () => undefined,
    );
    return reply;
  }

  async #callStudent(test: OpenTest, payload: Uint8Array): Promise<CallReply> {
    if (this.#open !== test || this.#jobDeadline.remaining() === 0) return { outcome: "crashed" };
    if (test.failure !== null) return test.failure.reply;
    const { vm } = test;
    if (vm === null || !test.ready) return { outcome: "crashed" };

    test.calls++;
    const result = await vm.call(payload);
    test.studentVmMs = Math.max(test.studentVmMs, result.studentVmMs ?? 0);
    // A VM exit or job closure may have decided the outcome while we waited.
    const decided = hostFailure(test);
    if (decided !== null) return decided.reply;
    if (this.#open !== test || this.#jobDeadline.expired) return { outcome: "crashed" };
    if (!result.ok) {
      const { failure } = result;
      switch (failure.kind) {
        case "timeout":
          return this.#timedOut(test);
        case "output_limit":
          return this.#fail(test, "crashed", { outcome: "output_limit" }, "Output limit exceeded.");
        case "protocol_error":
          return this.#fail(
            test,
            "error",
            { outcome: "protocol_error" },
            `The VM sent an invalid reply${failure.detail === undefined ? "" : `: ${failure.detail}`}.`,
          );
        case "crashed":
          return this.#fail(
            test,
            "crashed",
            { outcome: "crashed" },
            `The VM crashed: ${failure.detail ?? "unknown"}.`,
          );
      }
    }
    if (result.value.byteLength > this.#spec.limits.payloadBytes) {
      return this.#fail(
        test,
        "error",
        { outcome: "protocol_error" },
        "The reply exceeds the payload limit.",
      );
    }
    return { outcome: "ok", payload: result.value };
  }

  async endTest(request: EndTestRequest): Promise<EndTestReply> {
    const test = this.#open;
    if (test?.id !== request.testId) return { ok: false, error: "no such open test" };
    if (test.graderDeadline.remaining() === 0) {
      this.#expireGrader(test);
      return { ok: false, error: "grader timed out" };
    }
    await this.#record(test, request.score, request.feedback);
    return { ok: true };
  }

  /** Records a test the grader left open. */
  async close(detail: string): Promise<void> {
    const test = this.#open;
    if (test === null) {
      await this.#recording;
      return;
    }
    test.failure ??= { status: "error", reply: { outcome: "crashed" }, detail };
    await this.#record(test, 0, undefined);
  }

  #record(test: OpenTest, score: number, feedback: string | undefined): Promise<void> {
    this.#open = null;
    test.graderDeadline.cancel();
    const gradingWallMs = Math.round(performance.now() - test.started);
    this.#recording = this.#finishTest(test, score, feedback, gradingWallMs).finally(() => {
      this.#recording = null;
    });
    return this.#recording;
  }

  async #finishTest(
    test: OpenTest,
    score: number,
    feedback: string | undefined,
    gradingWallMs: number,
  ): Promise<void> {
    const exit = test.vm === null ? undefined : await stopVm(test.vm);
    if (exit !== undefined) this.#onExit(test, exit);

    const failure = test.failure;
    const clamped = failure === null ? clampScore(score, test.maxScore) : 0;
    const status: TestStatus = failure?.status ?? (clamped === test.maxScore ? "passed" : "failed");
    this.#tests.push({
      grader: this.#grader,
      name: test.name,
      status,
      score: clamped,
      maxScore: test.maxScore,
      ...(feedback === undefined ? {} : { feedback: truncate(feedback, MAX_TEXT) }),
      ...(failure === null ? {} : { detail: failure.detail }),
      ...studentOutput(exit?.output, this.#spec.limits.outputBytes),
      calls: test.calls,
      studentVmMs: Math.round(Math.max(test.studentVmMs, exit?.studentVmMs ?? 0)),
      gradingWallMs,
      durationMs: Math.round(performance.now() - test.started),
    });
  }

  /** Records a host-decided outcome (the first one wins) and kills the VM. */
  #fail(test: OpenTest, status: TestStatus, reply: CallReply, detail: string): CallReply {
    if (test.failure !== null) return test.failure.reply;
    test.failure = { status, reply, detail };
    test.vm?.dispose();
    return reply;
  }

  #timedOut(test: OpenTest): CallReply {
    return this.#fail(
      test,
      "timeout",
      { outcome: "timeout" },
      `Student VM time limit exceeded (${String(test.executionBudgetMs)} ms).`,
    );
  }

  #expireGrader(test: OpenTest): void {
    if (this.#open !== test) return;
    const detail = `Grader timed out in test "${test.name}" (${String(test.graderTimeoutMs)} ms).`;
    this.#fail(test, "grader_timeout", { outcome: "crashed" }, detail);
    this.#resolveGraderTimeout(detail);
  }

  #onExit(test: OpenTest, exit: VmExit): void {
    if (exit.reason === "disposed") return;
    if (exit.reason === "timeout") {
      this.#timedOut(test);
    } else if (exit.reason === "output_limit") {
      this.#fail(test, "crashed", { outcome: "output_limit" }, "Output limit exceeded.");
    } else {
      this.#fail(
        test,
        "crashed",
        { outcome: "crashed" },
        `The VM crashed: ${exit.detail ?? "unknown"}.`,
      );
    }
  }
}

/** Reads `test.failure` without the narrowing TypeScript applies across awaits. */
function hostFailure(test: OpenTest): OpenTest["failure"] {
  return test.failure;
}

function describeFailure(failure: VmFailure): string {
  return failure.detail === undefined ? failure.kind : `${failure.kind} (${failure.detail})`;
}
