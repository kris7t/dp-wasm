/**
 * The host side of the grader protocol for one grader run: opens tests in
 * student VMs, forwards calls, enforces the deadlines, and records the
 * results.
 */
import { roundScore, type TestResult, type TestStatus } from "@dp-wasm/model";

import { MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import type {
  BeginTestReply,
  BeginTestRequest,
  CallReply,
  CallRequest,
  EndTestReply,
  EndTestRequest,
  GraderHost,
  PlannedTest,
  RejectReplyReply,
  RejectReplyRequest,
  TestOutcome,
} from "../grader.ts";
import {
  type Artifact,
  HOST_EXITED,
  type HostLosses,
  HostLostError,
  hostName,
  type Outcome,
  type Vm,
  type VmExit,
  type VmFailure,
  type VmRole,
} from "../vm.ts";
import { JobExpiredError } from "./leases.ts";
import type { JobSpec } from "./spec.ts";
import type { VmPool } from "./vm-pool.ts";
import { describeFailure, studentOutput } from "./vm-results.ts";

export const HOST_LOST: unique symbol = Symbol("host lost");

/** A failure of the host rather than of the student or the grader. */
type HostFailure =
  /** Host processes were lost: the job is graded again. */
  | { kind: "host_lost"; losses: HostLosses }
  /** Anything else, e.g. leasing a VM failed: the job fails. */
  | { kind: "infrastructure"; detail: string };

/** What a test's session means for the job, once the test is recorded. */
export type Conclusion = { kind: "recorded" } | HostFailure;

/** How running the grader in a test's VM ended. */
export type GraderEnd =
  /** The grader returned. */
  | { kind: "returned" }
  /** The grader failed outside its test. */
  | { kind: "grader_failed"; error: string }
  /** The grader VM failed, other than by losing its host process. */
  | { kind: "vm_failed"; failure: VmFailure }
  /** The job's deadline, or the test's, expired. */
  | { kind: "expired" }
  /** The grader timed out in its test. */
  | { kind: "grader_timed_out" }
  /**
   * A host process of the test's VMs was lost. The session was told which
   * and why ({@link TestSession.loseHosts}): it alone keeps host failures.
   */
  | { kind: "host_lost" };

/** An outcome the host decided (timeout, crash, ...), whatever the grader then reports. */
interface StudentFailure {
  status: TestStatus;
  /** The reply to this and any later call in the test. */
  reply: CallReply;
  detail: string;
}

/** The student VM of an open test. */
type Student =
  /** Getting a VM with the submission loaded; `vm` once there is one. */
  | { state: "loading"; vm: Vm | null }
  | { state: "ready"; vm: Vm }
  /** The host decided the outcome; the VM, if any, is stopped. */
  | { state: "failed"; vm: Vm | null; failure: StudentFailure };

interface OpenTest {
  id: string;
  started: number;
  calls: number;
  /** Calls sent to the student VM and not yet answered. */
  inFlight: number;
  student: Student;
  executionBudgetMs: number;
  studentVmMs: number;
  graderDeadline: Deadline;
  graderTimeoutMs: number;
  pendingCalls: Promise<void>;
  /**
   * Aborted once the test needs no student VM: the host decided its
   * outcome, or it ended. Getting one is then abandoned.
   */
  vmUnneeded: AbortController;
}

/** How a test ended. */
type Ending =
  /** The grader ended it, with its verdict. */
  | {
      kind: "grader";
      outcome: Exclude<TestOutcome, { kind: "grader_error" }>;
      feedback?: string | undefined;
      failureFeedback?: string | undefined;
    }
  /** The grader ended it, reporting an error of its own. */
  | { kind: "grader_error"; error: string; feedback?: string | undefined }
  /** The host closed it: the grader left it open, e.g. because it timed out. */
  | { kind: "closed"; detail: string }
  /** The host failed, which abandons the test. */
  | { kind: "host_failed"; detail: string }
  /** The grader never began it. */
  | { kind: "unrun"; detail: string };

/**
 * Where the session's test is in its life. A host failure can come in any
 * phase, and ends the session in `host_failed`: the test is recorded as it
 * stands, and the job can't use its result.
 */
type Phase =
  | { kind: "waiting" }
  | { kind: "open"; test: OpenTest }
  /** `recorded` resolves once the test's result is. */
  | { kind: "ended"; ending: Ending["kind"]; recorded: Promise<void> }
  | { kind: "host_failed"; failure: HostFailure; recorded: Promise<void> };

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
  readonly #started: number;
  readonly #artifact: Artifact;
  readonly #jobDeadline: Deadline;
  readonly #tests: TestResult[];
  #phase: Phase = { kind: "waiting" };
  #resolveGraderTimeout!: (detail: string) => void;
  #resolveHostLost!: (lost: typeof HOST_LOST) => void;

  constructor(options: TestSessionOptions) {
    this.#students = options.students;
    this.#spec = options.spec;
    this.#grader = options.grader;
    this.#planned = options.planned;
    this.#index = options.index;
    this.#artifact = options.artifact;
    this.#jobDeadline = options.jobDeadline;
    this.#started = this.#jobDeadline.clock.now();
    this.#tests = options.tests;
    this.graderTimedOut = new Promise((resolve) => {
      this.#resolveGraderTimeout = resolve;
    });
    this.hostLost = new Promise((resolve) => {
      this.#resolveHostLost = resolve;
    });
  }

  /** Whether the test is past waiting for the grader to begin it. */
  get begun(): boolean {
    return this.#phase.kind !== "waiting";
  }

  /**
   * Whether the grader VM may run the next test, once running the grader
   * ended so: only if it returned after ending the test normally (see
   * `reusable`), and no host failed.
   */
  keepsGraderVm(end: GraderEnd): boolean {
    switch (end.kind) {
      case "returned": {
        const phase = this.#phase;
        return phase.kind === "ended" && reusable(phase.ending);
      }
      case "grader_failed":
      case "vm_failed":
      case "expired":
      case "grader_timed_out":
      case "host_lost":
        return false;
    }
  }

  /**
   * Records the test once running the grader ended so (an error if the
   * grader left it open), and tells what it means for the job.
   */
  async conclude(end: GraderEnd): Promise<Conclusion> {
    await this.close(this.#unendedDetail(end));
    const phase = this.#phase;
    return phase.kind === "host_failed" ? phase.failure : { kind: "recorded" };
  }

  /** Why the test is an error if the grader didn't end it, given how running the grader ended. */
  #unendedDetail(end: GraderEnd): string {
    switch (end.kind) {
      case "expired":
        return this.#jobDeadline.remaining() === 0
          ? "Grading timed out."
          : `The grader did not run the test within ${String(this.#planned.graderTimeoutMs ?? this.#spec.limits.graderTimeoutMs)} ms.`;
      case "vm_failed":
        return `The grader VM failed: ${describeFailure(end.failure)}.`;
      case "grader_failed":
        return `The grader failed: ${truncate(end.error, MAX_TEXT)}`;
      // On a lost host, the session recorded the test already.
      case "returned":
      case "grader_timed_out":
      case "host_lost":
        return "The grader did not end the test.";
    }
  }

  /** The open test, if any (read anew after an await). */
  #openTest(): OpenTest | null {
    return this.#phase.kind === "open" ? this.#phase.test : null;
  }

  #isOpen(test: OpenTest): boolean {
    return this.#openTest() === test;
  }

  /** Abandons the test because host processes of its VMs were lost. */
  loseHosts(losses: HostLosses): void {
    const [role = "student"] = Object.keys(losses) as VmRole[];
    this.#failHost({ kind: "host_lost", losses }, `The ${hostName(role)} host process was lost.`);
  }

  /**
   * Ends the session in `host_failed`, recording the test with `detail` if
   * it isn't recorded yet; in `host_failed` already, adds to the failure.
   */
  #failHost(failure: HostFailure, detail: string): void {
    const phase = this.#phase;
    let recorded: Promise<void>;
    switch (phase.kind) {
      case "waiting":
        this.#recordUnrun(detail);
        recorded = Promise.resolve();
        break;
      case "open":
        recorded = this.#record(phase.test, { kind: "host_failed", detail });
        break;
      case "ended":
        ({ recorded } = phase);
        break;
      case "host_failed":
        ({ recorded } = phase);
        failure = mergeHostFailures(phase.failure, failure);
        break;
    }
    this.#phase = { kind: "host_failed", failure, recorded };
    if (failure.kind === "host_lost") this.#resolveHostLost(HOST_LOST);
  }

  async beginTest(request: BeginTestRequest): Promise<BeginTestReply> {
    if (this.#jobDeadline.remaining() === 0) return { ok: false, error: "grading timed out" };
    if (this.#phase.kind !== "waiting") {
      return { ok: false, error: `this grader VM runs only test "${this.#planned.name}"` };
    }
    if (request.index !== this.#index) {
      return { ok: false, error: `expected test index ${String(this.#index)}` };
    }
    const { limits } = this.#spec;
    const graderTimeoutMs = this.#planned.graderTimeoutMs ?? limits.graderTimeoutMs;
    const test: OpenTest = {
      id: `${this.#grader}:${String(this.#index + 1)}`,
      started: this.#jobDeadline.clock.now(),
      calls: 0,
      inFlight: 0,
      student: { state: "loading", vm: null },
      executionBudgetMs: Math.min(
        this.#planned.timeoutMs ?? limits.testTimeoutMs,
        limits.testTimeoutMs,
      ),
      studentVmMs: 0,
      graderDeadline: new Deadline(
        graderTimeoutMs,
        () => {
          if (this.#isOpen(test)) this.#checkDeadlines(test);
        },
        this.#jobDeadline.clock,
      ),
      graderTimeoutMs,
      pendingCalls: Promise.resolve(),
      vmUnneeded: new AbortController(),
    };
    this.#phase = { kind: "open", test };

    let loaded: Outcome<undefined> | typeof EXPIRED;
    for (;;) {
      let vm: Vm;
      let reused: boolean;
      try {
        ({ vm, reused } = await this.#students.take(test.vmUnneeded.signal));
      } catch (error) {
        if (test.vmUnneeded.signal.aborted)
          return { ok: false, error: "test closed while leasing a VM" };
        if (error instanceof JobExpiredError || this.#jobDeadline.remaining() === 0) {
          return { ok: false, error: "grading timed out" };
        }
        if (error instanceof HostLostError) {
          this.loseHosts(error.losses);
          return { ok: false, error: "the sandbox host process was lost" };
        }
        this.#failHost(
          { kind: "infrastructure", detail: `leasing a VM failed: ${String(error)}` },
          "No VM was available.",
        );
        return { ok: false, error: "no VM was available" };
      }
      if (!this.#isOpen(test) || this.#jobDeadline.remaining() === 0) {
        vm.dispose();
        return { ok: false, error: "test closed while leasing a VM" };
      }
      if (test.student.state === "loading") test.student = { state: "loading", vm };
      void vm.exited.then((exit) => {
        // A reused VM that stopped before the test could use it is replaced (below).
        const { student } = test;
        if (this.#isOpen(test) && student.vm === vm && (student.state !== "loading" || !reused)) {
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
        this.#isOpen(test) &&
        this.#jobDeadline.remaining() > 0
      ) {
        if (test.student.state === "loading") test.student = { state: "loading", vm: null };
        vm.dispose();
        continue;
      }
      break;
    }

    if (!this.#isOpen(test)) return { ok: false, error: "test closed while loading" };
    if (loaded !== EXPIRED && !loaded.ok && loaded.failure.kind === "host_lost") {
      this.loseHosts({ student: loaded.failure.detail ?? HOST_EXITED });
      return { ok: false, error: "the sandbox host process was lost" };
    }
    const expired = this.#checkDeadlines(test);
    if (expired) return { ok: false, error: expired };
    if (loaded === EXPIRED) {
      this.#fail(test, "timeout", { outcome: "timeout" }, "Loading the submission timed out.");
    } else if (!loaded.ok) {
      this.#fail(
        test,
        "crashed",
        { outcome: "crashed" },
        `Loading the submission failed: ${describeFailure(loaded.failure)}.`,
      );
    } else if (test.student.state === "loading" && test.student.vm !== null) {
      test.student = { state: "ready", vm: test.student.vm };
    }
    return { ok: true, testId: test.id };
  }

  /** Loads the submission into `vm` for `test`, under the load deadline. */
  #load(test: OpenTest, vm: Vm): Promise<Outcome<undefined> | typeof EXPIRED> {
    const loadDeadline = new Deadline(
      this.#spec.limits.loadTimeoutMs,
      undefined,
      this.#jobDeadline.clock,
    );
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
    const test = this.#openTest();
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
    if (!this.#isOpen(test)) return { outcome: "crashed" };
    this.#checkDeadlines(test);
    const { student } = test;
    if (student.state === "failed") return student.failure.reply;
    if (student.state !== "ready") return { outcome: "crashed" };

    test.calls++;
    const result = await student.vm.call(payload);
    test.studentVmMs = Math.max(test.studentVmMs, result.studentVmMs ?? 0);
    // A VM exit or job closure may have decided the outcome while we waited.
    const decided = test.student;
    if (decided.state === "failed") return decided.failure.reply;
    if (!this.#isOpen(test)) return { outcome: "crashed" };
    // Losing the host invalidates the whole attempt, even at a deadline.
    if ((result.ok || result.failure.kind !== "host_lost") && this.#checkDeadlines(test)) {
      return { outcome: "crashed" };
    }
    if (!result.ok) {
      const { failure } = result;
      switch (failure.kind) {
        case "host_lost":
          this.loseHosts({ student: failure.detail ?? HOST_EXITED });
          return { outcome: "crashed" };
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

  rejectReply(request: RejectReplyRequest): Promise<RejectReplyReply> {
    const test = this.#openTest();
    if (test?.id !== request.testId)
      return Promise.resolve({ ok: false, error: "no such open test" });
    const expired = this.#checkDeadlines(test);
    if (expired) return Promise.resolve({ ok: false, error: expired });
    this.#fail(
      test,
      "crashed",
      { outcome: "protocol_error" },
      `The VM sent an invalid reply: ${request.detail}.`,
    );
    return Promise.resolve({ ok: true });
  }

  async endTest(request: EndTestRequest): Promise<EndTestReply> {
    const test = this.#openTest();
    if (test?.id !== request.testId) return { ok: false, error: "no such open test" };
    const expired = this.#checkDeadlines(test);
    if (expired) return { ok: false, error: expired };
    const { outcome, feedback, failureFeedback } = request;
    await this.#record(
      test,
      outcome.kind === "grader_error"
        ? { kind: "grader_error", error: outcome.error, feedback }
        : { kind: "grader", outcome, feedback, failureFeedback },
    );
    return { ok: true };
  }

  /**
   * Records the test if the grader left it open, or never began it (an
   * error, with `detail`); otherwise waits until it is recorded. For when
   * the grader didn't run, or running it was abandoned; see `conclude`.
   */
  async close(detail: string): Promise<void> {
    const phase = this.#phase;
    switch (phase.kind) {
      case "waiting":
        this.#recordUnrun(detail);
        return;
      case "open":
        this.#checkDeadlines(phase.test);
        await this.#record(phase.test, { kind: "closed", detail });
        return;
      case "ended":
      case "host_failed":
        await phase.recorded;
        return;
    }
  }

  #recordUnrun(detail: string): void {
    this.#phase = { kind: "ended", ending: "unrun", recorded: Promise.resolve() };
    const elapsedMs = Math.round(this.#jobDeadline.clock.now() - this.#started);
    this.#tests.push(unrunTest(this.#grader, this.#planned, detail, elapsedMs));
  }

  #record(test: OpenTest, ending: Ending): Promise<void> {
    test.graderDeadline.cancel();
    test.vmUnneeded.abort(new Error("the test ended"));
    const gradingWallMs = Math.round(this.#jobDeadline.clock.now() - test.started);
    // Ended before the result is recorded, so that nothing changes the test's outcome meanwhile.
    const ended = { kind: "ended" as const, ending: ending.kind, recorded: Promise.resolve() };
    this.#phase = ended;
    ended.recorded = this.#finishTest(test, ending, gradingWallMs);
    return ended.recorded;
  }

  async #finishTest(test: OpenTest, ending: Ending, gradingWallMs: number): Promise<void> {
    // Kept for the next test only if the test ended normally (see
    // `reusable`), and the student VM is ready, with no call still running.
    const clean = reusable(ending.kind) && test.student.state === "ready" && test.inFlight === 0;
    const { vm } = test.student;
    const released = vm === null ? undefined : await this.#students.release(vm, clean);
    if (released?.exit !== undefined) this.#onExit(test, released.exit);
    if (released?.lost !== undefined) this.loseHosts({ student: released.lost });

    // What the host decided, e.g. that the student VM timed out, comes first:
    // a grader that then fails on the missing result didn't make a mistake.
    const { student } = test;
    const failure = student.state === "failed" ? student.failure : endingFailure(ending);
    const { status, score } =
      failure === undefined && ending.kind === "grader"
        ? verdictOf(ending.outcome, this.#planned.maxScore)
        : { status: failure?.status ?? "error", score: 0 };
    const explicit = "feedback" in ending ? ending.feedback : undefined;
    const incomplete = status === "failed" || status === "timeout" || status === "crashed";
    const feedback =
      explicit ?? (ending.kind === "grader" && incomplete ? ending.failureFeedback : undefined);
    const { required } = this.#planned;
    // A host can report any finite time. Bound it before summing across
    // tests, using the coordinator's clock and excluding teardown.
    const reported = Math.max(test.studentVmMs, released?.studentVmMs ?? 0);
    const studentVmMs = test.calls === 0 ? 0 : Math.min(gradingWallMs, Math.round(reported));
    this.#tests.push({
      grader: this.#grader,
      name: this.#planned.name,
      status,
      score,
      maxScore: this.#planned.maxScore,
      ...(required === undefined ? {} : { required }),
      ...(feedback === undefined ? {} : { feedback: truncate(feedback, MAX_TEXT) }),
      ...(failure === undefined ? {} : { detail: failure.detail }),
      ...studentOutput(released?.output, this.#spec.limits.outputBytes),
      calls: test.calls,
      studentVmMs,
      gradingWallMs,
      durationMs: Math.round(this.#jobDeadline.clock.now() - test.started),
    });
  }

  /** Records a host-decided outcome (the first one wins) and kills the VM. */
  #fail(test: OpenTest, status: TestStatus, reply: CallReply, detail: string): CallReply {
    const { student } = test;
    if (student.state === "failed") return student.failure.reply;
    test.student = { state: "failed", vm: student.vm, failure: { status, reply, detail } };
    test.vmUnneeded.abort(new Error(detail));
    student.vm?.dispose();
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

  /**
   * A reply may be dispatched before an already due timer. Check the clock
   * while the test is open. At a tie the job deadline takes precedence over
   * the grader's, then the student reply. An earlier failure stands (#fail).
   */
  #checkDeadlines(test: OpenTest): string | undefined {
    if (this.#jobDeadline.remaining() === 0) {
      this.#fail(test, "error", { outcome: "crashed" }, "Grading timed out.");
      return "grading timed out";
    }
    if (test.graderDeadline.remaining() > 0) return undefined;
    const detail = `Grader timed out in test "${this.#planned.name}" (${String(test.graderTimeoutMs)} ms).`;
    this.#fail(test, "grader_timeout", { outcome: "crashed" }, detail);
    this.#resolveGraderTimeout(detail);
    return "grader timed out";
  }

  #onExit(test: OpenTest, exit: VmExit): void {
    if (this.#isOpen(test)) this.#checkDeadlines(test);
    if (exit.reason === "disposed") return;
    if (exit.reason === "host_lost") {
      this.loseHosts({ student: exit.detail ?? HOST_EXITED });
    } else if (exit.reason === "unconfirmed") {
      // Not the submission's doing: the job fails (see `Leases`).
      this.#failHost(
        { kind: "infrastructure", detail: exit.detail ?? "a VM's teardown is unconfirmed" },
        "The sandbox host process couldn't be torn down.",
      );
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

/** The result of a planned test that didn't run, with `detail` saying why. */
function unrunTest(
  grader: string,
  planned: PlannedTest,
  detail: string,
  elapsedMs = 0,
): TestResult {
  return {
    grader,
    name: planned.name,
    status: "error",
    score: 0,
    maxScore: planned.maxScore,
    ...(planned.required === undefined ? {} : { required: planned.required }),
    detail,
    calls: 0,
    studentVmMs: 0,
    gradingWallMs: elapsedMs,
    durationMs: elapsedMs,
  };
}

/**
 * Records each test of `plan` that `tests` has no result for yet as not run,
 * so that a job that stops early still records every planned test. Tests
 * are recorded in the order of their plans, so the missing ones are those
 * after the grader's last recorded test.
 */
export function recordUnrunTests(
  tests: TestResult[],
  grader: string,
  plan: readonly PlannedTest[],
  detail: string,
): void {
  const recorded = tests.filter((test) => test.grader === grader).length;
  for (const planned of plan.slice(recorded)) tests.push(unrunTest(grader, planned, detail));
}

/**
 * Whether a test's VMs, the grader's and the student's, may run the next
 * test after it ended so: only after a normal end, when nothing can have
 * left them in a state the next test doesn't expect. No `default`, so that
 * a new ending must be decided on.
 */
function reusable(ending: Ending["kind"]): boolean {
  switch (ending) {
    case "grader":
      return true;
    case "grader_error":
    case "closed":
    case "host_failed":
    case "unrun":
      return false;
  }
}

/**
 * One host failure from two: losses add up, the first detail of each host
 * process kept, and a lost host process replaces any other failure, since
 * the job is graded again.
 */
function mergeHostFailures(first: HostFailure, second: HostFailure): HostFailure {
  if (first.kind === "host_lost" && second.kind === "host_lost") {
    return { kind: "host_lost", losses: { ...second.losses, ...first.losses } };
  }
  return first.kind === "host_lost" || second.kind !== "host_lost" ? first : second;
}

/**
 * The status and score of a test the grader ended, by its verdict: a score
 * passes if it is the maximum once rounded to a micropoint (see
 * `roundScore`), so on a zero-point test any score does.
 */
function verdictOf(
  outcome: Exclude<TestOutcome, { kind: "grader_error" }>,
  maxScore: number,
): { status: "passed" | "failed"; score: number } {
  switch (outcome.kind) {
    case "pass":
      return { status: "passed", score: maxScore };
    case "fail":
      return { status: "failed", score: 0 };
    case "score": {
      const score = roundScore(outcome.score, maxScore);
      return { status: score === maxScore ? "passed" : "failed", score };
    }
  }
}

/** The outcome an ending decides, unless the host decided one first. */
function endingFailure(ending: Ending): { status: TestStatus; detail: string } | undefined {
  switch (ending.kind) {
    case "grader":
      return undefined;
    case "grader_error":
      return { status: "grader_error", detail: ending.error };
    case "closed":
    case "host_failed":
    case "unrun":
      return { status: "error", detail: ending.detail };
  }
}
