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

const MAX_DIAGNOSTICS = 50;
const MAX_TEXT = 10_000;
const MAX_LOG = 64 * 1024;
const EXIT_WAIT_MS = 1_000;

/** Grades one submission. Never throws; failures are reported in the result. */
export async function runJob(provider: VmProvider, spec: JobSpec): Promise<JobResult> {
  const started = performance.now();
  const jobDeadline = new Deadline(spec.limits.jobTimeoutMs);
  const tests: TestResult[] = [];
  const log: string[] = [];
  let compileResult: CompileResult = { ok: false, diagnostics: [] };
  const finish = (status: JobStatus, compile: CompileResult, error?: string): JobResult => ({
    submission: spec.submission,
    status,
    ...(error === undefined ? {} : { error }),
    compile,
    ...(log.length === 0 ? {} : { log: truncate(log.join(""), MAX_LOG) }),
    tests,
    score: tests.reduce((sum, t) => sum + t.score, 0),
    maxScore: tests.reduce((sum, t) => sum + t.maxScore, 0),
    durationMs: Math.round(performance.now() - started),
  });

  try {
    const size = new TextEncoder().encode(spec.source).byteLength;
    if (size > spec.maxBytes) {
      return finish("compile_error", {
        ok: false,
        diagnostics: [
          `Submission is ${String(size)} bytes; the limit is ${String(spec.maxBytes)}.`,
        ],
      });
    }

    const compiled = await compile(provider, spec, jobDeadline);
    compileResult = compiled.result;
    if (!compiled.ok) return finish("compile_error", compiled.result);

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
  | { ok: true; result: CompileResult; artifact: Uint8Array; info: Uint8Array }
  | { ok: false; result: CompileResult };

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
  if (
    compiled.artifact.byteLength > limits.payloadBytes ||
    compiled.info.byteLength > limits.payloadBytes
  ) {
    return failed([`The compiled submission exceeds ${String(limits.payloadBytes)} bytes.`]);
  }
  return {
    ok: true,
    result: { ok: true, diagnostics, ...output },
    artifact: compiled.artifact,
    info: compiled.info,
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
  compiled: { artifact: Uint8Array; info: Uint8Array },
  jobDeadline: Deadline,
  tests: TestResult[],
  log: string[],
): Promise<GradeOutcome> {
  if (jobDeadline.expired) return { kind: "error", error: "grading timed out" };

  const vm = await provider.lease(spec.runtime, {
    role: "grader",
    memoryBytes: spec.limits.graderMemoryBytes,
    outputBytes: MAX_LOG,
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
    const outcome = await within(
      vm.runGrader(
        { fileName: grader.fileName, source: grader.source, include: grader.include },
        compiled.info,
        session,
        jobDeadline.remaining(),
      ),
      jobDeadline,
    );
    const exited = stopVm(vm);
    await session.close(
      outcome === EXPIRED ? "Grading timed out." : "The grader did not end the test.",
    );
    log.push((await exited)?.output?.map(([, text]) => text).join("") ?? "");

    if (session.infrastructureError !== undefined) {
      return { kind: "infrastructure", error: session.infrastructureError };
    }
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
  }
}

interface OpenTest {
  id: string;
  name: string;
  maxScore: number;
  started: number;
  calls: number;
  vm: Vm | null;
  deadline: Deadline | null;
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
  readonly #provider: VmProvider;
  readonly #spec: JobSpec;
  readonly #grader: string;
  readonly #artifact: Uint8Array;
  readonly #jobDeadline: Deadline;
  readonly #tests: TestResult[];
  #open: OpenTest | null = null;
  #counter = 0;
  /** Set when the host failed (not the student or the grader); fails the job. */
  infrastructureError: string | undefined;

  constructor(options: TestSessionOptions) {
    this.#provider = options.provider;
    this.#spec = options.spec;
    this.#grader = options.grader;
    this.#artifact = options.artifact;
    this.#jobDeadline = options.jobDeadline;
    this.#tests = options.tests;
  }

  async beginTest(request: BeginTestRequest): Promise<BeginTestReply> {
    if (this.#jobDeadline.expired) return { ok: false, error: "grading timed out" };
    if (this.#open !== null) return { ok: false, error: `test "${this.#open.name}" is still open` };

    const { limits } = this.#spec;
    const test: OpenTest = {
      id: `${this.#grader}:${String(++this.#counter)}`,
      name: request.name,
      maxScore: request.maxScore,
      started: performance.now(),
      calls: 0,
      vm: null,
      deadline: null,
      failure: null,
    };
    this.#open = test;

    let vm: Vm;
    try {
      vm = await this.#provider.lease(this.#spec.runtime, {
        role: "student",
        memoryBytes: limits.memoryBytes,
        outputBytes: limits.outputBytes,
      });
    } catch (error) {
      this.infrastructureError ??= `leasing a VM failed: ${String(error)}`;
      this.#fail(test, "error", { outcome: "crashed" }, "No VM was available.");
      return { ok: true, testId: test.id };
    }
    test.vm = vm;
    void vm.exited.then((exit) => {
      if (this.#open === test) this.#onExit(test, exit);
    });

    const loadDeadline = new Deadline(
      Math.min(limits.loadTimeoutMs, this.#jobDeadline.remaining()),
    );
    const loaded = await within(vm.load(this.#artifact, loadDeadline.remaining()), loadDeadline);
    loadDeadline.cancel();
    if (loaded === EXPIRED) {
      this.#fail(test, "timeout", { outcome: "timeout" }, "Loading the submission timed out.");
    } else if (!loaded.ok) {
      this.#fail(
        test,
        "crashed",
        { outcome: "crashed" },
        `Loading the submission failed: ${describeFailure(loaded.failure)}.`,
      );
    }

    // The test's own deadline starts once the submission is loaded.
    if (test.failure === null) {
      const timeoutMs = Math.min(
        request.timeoutMs ?? limits.testTimeoutMs,
        limits.testTimeoutMs,
        this.#jobDeadline.remaining(),
      );
      test.deadline = new Deadline(timeoutMs, () => {
        this.#fail(
          test,
          "timeout",
          { outcome: "timeout" },
          `Timed out after ${String(timeoutMs)} ms.`,
        );
      });
    }
    return { ok: true, testId: test.id };
  }

  async call(request: CallRequest): Promise<CallReply> {
    const test = this.#open;
    if (test?.id !== request.testId) return { outcome: "invalid", error: "no such open test" };
    if (request.payload.byteLength > this.#spec.limits.payloadBytes) {
      return { outcome: "invalid", error: "payload too large" };
    }
    if (test.failure !== null) return test.failure.reply;
    const { vm, deadline } = test;
    if (vm === null || deadline === null) return { outcome: "crashed" };

    test.calls++;
    const result = await within(vm.call(request.payload, deadline.remaining()), deadline);
    // The deadline or a VM exit may have decided the outcome while we waited.
    const decided = hostFailure(test);
    if (decided !== null) return decided.reply;
    if (result === EXPIRED) return { outcome: "timeout" };
    if (!result.ok) {
      const { failure } = result;
      switch (failure.kind) {
        case "output_limit":
          return this.#fail(test, "crashed", { outcome: "output_limit" }, "Output limit exceeded.");
        case "protocol_error":
          return this.#fail(
            test,
            "error",
            { outcome: "protocol_error" },
            "The VM sent an invalid reply.",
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
    await this.#record(test, request.score, request.feedback);
    return { ok: true };
  }

  /** Records a test the grader left open. */
  async close(detail: string): Promise<void> {
    const test = this.#open;
    if (test === null) return;
    test.failure ??= { status: "error", reply: { outcome: "crashed" }, detail };
    await this.#record(test, 0, undefined);
  }

  async #record(test: OpenTest, score: number, feedback: string | undefined): Promise<void> {
    this.#open = null;
    test.deadline?.cancel();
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
      durationMs: Math.round(performance.now() - test.started),
    });
  }

  /** Records a host-decided outcome (the first one wins) and kills the VM. */
  #fail(test: OpenTest, status: TestStatus, reply: CallReply, detail: string): CallReply {
    if (test.failure !== null) return test.failure.reply;
    test.failure = { status, reply, detail };
    test.deadline?.cancel();
    test.vm?.dispose();
    return reply;
  }

  #onExit(test: OpenTest, exit: VmExit): void {
    if (exit.reason === "disposed") return;
    if (exit.reason === "output_limit") {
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
