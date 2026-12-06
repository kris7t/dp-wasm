/**
 * The host side of the grader protocol for one grader run: opens tests in
 * student VMs, forwards calls, enforces the deadlines, and records the
 * results.
 */
import {
  type BeginTestReply,
  type BeginTestRequest,
  type CallReply,
  type CallRequest,
  clampScore,
  type EndTestReply,
  type EndTestRequest,
  type GraderHost,
  type TestResult,
  type TestStatus,
} from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import {
  type Artifact,
  HostLostError,
  type Outcome,
  type PlannedTest,
  type Vm,
  type VmExit,
} from "../vm.ts";
import { JobExpiredError } from "./leases.ts";
import type { JobSpec } from "./spec.ts";
import type { VmPool } from "./vm-pool.ts";
import { describeFailure, studentOutput } from "./vm-results.ts";

export const HOST_LOST: unique symbol = Symbol("host lost");
/** Only seen in a result if grading it again isn't possible. */
const HOST_LOST_DETAIL = "The sandbox host process was lost.";

interface OpenTest {
  id: string;
  name: string;
  maxScore: number;
  started: number;
  calls: number;
  /** Calls sent to the student VM and not yet answered. */
  inFlight: number;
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
  /** The job's student VMs, kept from one test to the next as its isolation allows. */
  students: VmPool;
  spec: JobSpec;
  grader: string;
  /** The one test this session serves, and its place in the grader's plan. */
  planned: PlannedTest;
  index: number;
  artifact: Artifact;
  jobDeadline: Deadline;
  /** Results are appended here. */
  tests: TestResult[];
}

/**
 * Serves the grader protocol for one test of a grader, run in its own grader
 * VM, and records it: also if the grader never got to run it.
 */
export class TestSession implements GraderHost {
  readonly graderTimedOut: Promise<string>;
  /** Resolves when a host process this run uses is lost; the run is then abandoned. */
  readonly hostLost: Promise<typeof HOST_LOST>;
  readonly #students: VmPool;
  readonly #spec: JobSpec;
  readonly #grader: string;
  readonly #planned: PlannedTest;
  readonly #index: number;
  readonly #started = performance.now();
  #begun = false;
  readonly #artifact: Artifact;
  readonly #jobDeadline: Deadline;
  readonly #tests: TestResult[];
  #open: OpenTest | null = null;
  #recording: Promise<void> | null = null;
  #resolveGraderTimeout!: (detail: string) => void;
  #resolveHostLost!: (lost: typeof HOST_LOST) => void;
  /** Set when the host failed (not the student or the grader); fails the job. */
  infrastructureError: string | undefined;
  /** Why a host process was lost, if one was; the job is then graded again. */
  lost: string | undefined;

  constructor(options: TestSessionOptions) {
    this.#students = options.students;
    this.#spec = options.spec;
    this.#grader = options.grader;
    this.#planned = options.planned;
    this.#index = options.index;
    this.#artifact = options.artifact;
    this.#jobDeadline = options.jobDeadline;
    this.#tests = options.tests;
    this.graderTimedOut = new Promise((resolve) => {
      this.#resolveGraderTimeout = resolve;
    });
    this.hostLost = new Promise((resolve) => {
      this.#resolveHostLost = resolve;
    });
  }

  /** Whether the grader began the test. */
  get begun(): boolean {
    return this.#begun;
  }

  loseHost(detail = "the host process exited"): void {
    this.lost ??= detail;
    this.#resolveHostLost(HOST_LOST);
  }

  async beginTest(request: BeginTestRequest): Promise<BeginTestReply> {
    if (this.#jobDeadline.remaining() === 0) return { ok: false, error: "grading timed out" };
    if (this.#begun) {
      return { ok: false, error: `this grader VM runs only test "${this.#planned.name}"` };
    }
    if (request.name !== this.#planned.name || request.maxScore !== this.#planned.maxScore) {
      return { ok: false, error: `expected test "${this.#planned.name}"` };
    }
    this.#begun = true;

    const { limits } = this.#spec;
    const graderTimeoutMs = request.graderTimeoutMs ?? limits.graderTimeoutMs;
    const test: OpenTest = {
      id: `${this.#grader}:${String(this.#index + 1)}`,
      name: request.name,
      maxScore: request.maxScore,
      started: performance.now(),
      calls: 0,
      inFlight: 0,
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

    let loaded: Outcome<undefined> | typeof EXPIRED;
    for (;;) {
      let vm: Vm;
      let reused: boolean;
      try {
        ({ vm, reused } = await this.#students.take());
      } catch (error) {
        if (error instanceof JobExpiredError || this.#jobDeadline.remaining() === 0) {
          return { ok: false, error: "grading timed out" };
        }
        if (error instanceof HostLostError) {
          this.loseHost(error.message);
          this.#fail(test, "error", { outcome: "crashed" }, HOST_LOST_DETAIL);
          return { ok: false, error: "the sandbox host process was lost" };
        }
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
        // A reused VM that stopped before the test could use it is replaced (below).
        if (this.#open === test && test.vm === vm && (test.ready || !reused)) {
          this.#onExit(test, exit);
        }
      });

      loaded = await this.#load(test, vm);
      // The VM of the previous test stopped since, or couldn't start this
      // one: the test gets a fresh VM.
      if (
        reused &&
        loaded !== EXPIRED &&
        !loaded.ok &&
        loaded.failure.kind !== "host_lost" &&
        this.#open === test &&
        this.#jobDeadline.remaining() > 0
      ) {
        test.vm = null;
        vm.dispose();
        continue;
      }
      break;
    }

    if (this.#jobDeadline.remaining() === 0) return { ok: false, error: "grading timed out" };
    if (this.#open !== test) return { ok: false, error: "test closed while loading" };
    if (loaded === EXPIRED) {
      this.#fail(test, "timeout", { outcome: "timeout" }, "Loading the submission timed out.");
    } else if (!loaded.ok && loaded.failure.kind === "host_lost") {
      this.loseHost(loaded.failure.detail);
      this.#fail(test, "error", { outcome: "crashed" }, HOST_LOST_DETAIL);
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

  /** Loads the submission into `vm` for `test`, under the load deadline. */
  #load(test: OpenTest, vm: Vm): Promise<Outcome<undefined> | typeof EXPIRED> {
    const loadDeadline = new Deadline(this.#spec.limits.loadTimeoutMs);
    return within(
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
  }

  async call(request: CallRequest): Promise<CallReply> {
    const test = this.#open;
    if (test?.id !== request.testId) return { outcome: "invalid", error: "no such open test" };
    if (request.payload.byteLength > this.#spec.limits.payloadBytes) {
      return { outcome: "invalid", error: "payload too large" };
    }
    test.inFlight++;
    const reply = test.pendingCalls
      .then(() => this.#callStudent(test, request.payload))
      .finally(() => {
        test.inFlight--;
      });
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
        // The student VM's doing, like its output: it is untrusted.
        case "protocol_error":
          return this.#fail(
            test,
            "crashed",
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
        case "host_lost":
          this.loseHost(failure.detail);
          return this.#fail(test, "error", { outcome: "crashed" }, HOST_LOST_DETAIL);
      }
    }
    if (result.value.byteLength > this.#spec.limits.payloadBytes) {
      return this.#fail(
        test,
        "crashed",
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
    // What the host decided, e.g. that the student VM timed out, comes first:
    // a grader that then fails on the missing result didn't make a mistake.
    if (request.graderError !== undefined) {
      test.failure ??= {
        status: "grader_error",
        reply: { outcome: "crashed" },
        detail: request.graderError,
      };
    }
    await this.#record(test, request.score, request.feedback);
    return { ok: true };
  }

  /** Records a test the grader left open. */
  /**
   * Records the test if the grader left it open, or never began it (an
   * error, with `detail`); otherwise waits until it is recorded.
   */
  async close(detail: string): Promise<void> {
    const test = this.#open;
    if (test === null) {
      if (!this.#begun) {
        this.#begun = true;
        this.#recordUnrun(detail);
      }
      await this.#recording;
      return;
    }
    test.failure ??= { status: "error", reply: { outcome: "crashed" }, detail };
    await this.#record(test, 0, undefined);
  }

  #recordUnrun(detail: string): void {
    const elapsedMs = Math.round(performance.now() - this.#started);
    this.#tests.push({
      grader: this.#grader,
      name: this.#planned.name,
      status: "error",
      score: 0,
      maxScore: this.#planned.maxScore,
      detail,
      calls: 0,
      studentVmMs: 0,
      gradingWallMs: elapsedMs,
      durationMs: elapsedMs,
    });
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
    // Kept for the next test only if this one ended normally, with no call
    // still running in it.
    const clean = test.failure === null && test.ready && test.inFlight === 0;
    const released = test.vm === null ? undefined : await this.#students.release(test.vm, clean);
    if (released?.exit !== undefined) this.#onExit(test, released.exit);
    if (released?.lost !== undefined) this.loseHost(released.lost);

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
      ...studentOutput(released?.output, this.#spec.limits.outputBytes),
      calls: test.calls,
      studentVmMs: Math.round(Math.max(test.studentVmMs, released?.studentVmMs ?? 0)),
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
    if (exit.reason === "host_lost") {
      this.loseHost(exit.detail);
      this.#fail(test, "error", { outcome: "crashed" }, HOST_LOST_DETAIL);
    } else if (exit.reason === "timeout") {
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
