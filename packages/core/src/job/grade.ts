/**
 * Running one grader: each test of its plan, serving its requests with a
 * {@link TestSession}, in grader VMs that its tests share as the job's
 * isolation mode allows.
 */
import type { TestResult } from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import {
  type Artifact,
  HostLostError,
  type PlannedTest,
  type Vm,
  type VmOutputChunk,
} from "../vm.ts";
import { JobExpiredError, type Leases } from "./leases.ts";
import { planProblem } from "./plan.ts";
import type { GraderSource, JobSpec } from "./spec.ts";
import { HOST_LOST, TestSession } from "./test-session.ts";
import { vmOptions } from "./vm-options.ts";
import { VmPool } from "./vm-pool.ts";
import { describeFailure, stopVm } from "./vm-results.ts";

/** `error`: the grader doesn't compile. */
export type GradeOutcome = { kind: "ok" } | { kind: "error" | "infrastructure"; error: string };

type Build = NonNullable<GraderSource["build"]>;

/**
 * Runs the grader's tests in order and records each: a test whose grader
 * fails or times out is recorded as such, and the next one still runs.
 */
export async function grade(
  leases: Leases,
  spec: JobSpec,
  grader: GraderSource,
  compiled: { artifact: Artifact },
  students: VmPool,
  jobDeadline: Deadline,
  tests: TestResult[],
  log: string[],
): Promise<GradeOutcome> {
  const build = grader.build ?? (await buildGrader(leases, spec, grader, jobDeadline));
  if (!("artifact" in build)) return build;
  const vms = new GraderVms(
    new VmPool({
      leases,
      vmOptions: vmOptions("grader", spec.limits),
      mode: spec.isolation.grader,
      recycleTimeoutMs: spec.limits.loadTimeoutMs,
      jobDeadline,
    }),
    log,
  );
  try {
    for (const [index, planned] of build.tests.entries()) {
      const session = new TestSession({
        students,
        spec,
        grader: grader.name,
        planned,
        index,
        artifact: compiled.artifact,
        jobDeadline,
        tests,
      });
      const outcome = await gradeTest(vms, spec, build, index, planned, session, jobDeadline);
      if (outcome.kind !== "ok") return outcome;
    }
    return { kind: "ok" };
  } finally {
    await vms.close();
  }
}

/**
 * The grader VMs of one grader's tests (see {@link VmPool}); reusing one
 * saves booting a VM per test. What they write goes to the job's log after
 * each test.
 */
class GraderVms {
  readonly #pool: VmPool;
  readonly #log: string[];

  constructor(pool: VmPool, log: string[]) {
    this.#pool = pool;
    this.#log = log;
  }

  take(): Promise<{ vm: Vm; reused: boolean }> {
    return this.#pool.take();
  }

  /**
   * Ends `vm`'s test (see {@link VmPool.release}), and logs its output.
   * Throws {@link HostLostError} if its host process was lost.
   */
  async release(vm: Vm, clean: boolean): Promise<void> {
    const released = await this.#pool.release(vm, clean);
    this.#write(released.output);
    if (released.lost !== undefined) throw new HostLostError(released.lost);
  }

  async close(): Promise<void> {
    this.#write((await this.#pool.close())?.output ?? []);
  }

  #write(output: VmOutputChunk[]): void {
    this.#log.push(output.map(([, text]) => text).join(""));
  }
}

async function gradeTest(
  vms: GraderVms,
  spec: JobSpec,
  build: Build,
  index: number,
  planned: PlannedTest,
  session: TestSession,
  jobDeadline: Deadline,
): Promise<GradeOutcome> {
  for (;;) {
    if (jobDeadline.expired) {
      await session.close("Grading timed out.");
      return { kind: "ok" };
    }
    let vm: Vm;
    let reused: boolean;
    try {
      ({ vm, reused } = await vms.take());
    } catch (error) {
      if (!(error instanceof JobExpiredError)) throw error;
      await session.close("Grading timed out.");
      return { kind: "ok" };
    }

    // The test's grader deadline runs from beginTest; this one also covers
    // loading the grader before it.
    const graderTimeoutMs = planned.graderTimeoutMs ?? spec.limits.graderTimeoutMs;
    const testDeadline = new Deadline(graderTimeoutMs + spec.limits.loadTimeoutMs);
    let kept = false;
    let retry = false;
    try {
      const unsubscribe = onHostLost(vm, session);
      const run = within(
        vm.runGrader(build.artifact, index, session, jobDeadline.remaining()),
        jobDeadline,
        testDeadline,
      );
      const outcome = await Promise.race([run, session.graderTimedOut, session.hostLost]);
      unsubscribe();

      // The VM of the previous test stopped since (e.g. its output exceeded
      // the limit just then): the test gets a fresh one.
      if (
        reused &&
        !session.begun &&
        typeof outcome === "object" &&
        !outcome.ok &&
        outcome.failure.kind !== "host_lost"
      ) {
        retry = true;
        await vms.release(vm, false);
        continue;
      }

      const clean =
        typeof outcome === "object" &&
        outcome.ok &&
        session.lost === undefined &&
        session.infrastructureError === undefined;
      // Stopped before the test is closed, so that a grader that timed out
      // can't send more requests.
      const stopped = clean ? undefined : vms.release(vm, false);

      let detail = "The grader did not end the test.";
      if (outcome === EXPIRED) {
        detail =
          jobDeadline.remaining() === 0
            ? "Grading timed out."
            : `The grader did not run the test within ${String(graderTimeoutMs)} ms.`;
      } else if (typeof outcome === "object" && !outcome.ok) {
        if (outcome.failure.kind === "host_lost") session.loseHost(outcome.failure.detail);
        detail = `The grader VM failed: ${describeFailure(outcome.failure)}.`;
      } else if (typeof outcome === "object" && !outcome.value.ok) {
        detail = `The grader failed: ${truncate(outcome.value.error, MAX_TEXT)}`;
      }
      await session.close(detail);
      await stopped;

      const lost = session.lost;
      if (lost !== undefined || outcome === HOST_LOST) {
        throw new HostLostError(lost ?? "the host process exited");
      }
      if (session.infrastructureError !== undefined) {
        return { kind: "infrastructure", error: session.infrastructureError };
      }
      if (clean) {
        // Kept for the next test, if it can be.
        kept = true;
        await vms.release(vm, true);
      }
      return { kind: "ok" };
    } finally {
      testDeadline.cancel();
      if (!kept) vm.dispose();
      if (!retry) await session.close("The grader stopped before ending the test.");
    }
  }
}

/** Reports the loss of `vm`'s host process to `session`, until unsubscribed. */
function onHostLost(vm: Vm, session: TestSession): () => void {
  let subscribed = true;
  void vm.exited.then((exit) => {
    if (subscribed && exit.reason === "host_lost") session.loseHost(exit.detail);
  });
  return () => {
    subscribed = false;
  };
}

/**
 * Compiles the grader in a grader VM, for graders not compiled ahead (see
 * `compileGraders`).
 */
async function buildGrader(
  leases: Leases,
  spec: JobSpec,
  grader: GraderSource,
  jobDeadline: Deadline,
): Promise<Build | GradeOutcome> {
  let vm: Vm;
  try {
    vm = await leases.lease(vmOptions("grader", spec.limits));
  } catch (error) {
    if (error instanceof JobExpiredError) return { kind: "error", error: "grading timed out" };
    throw error;
  }
  try {
    const { fileName, source, include, compileOnly } = grader;
    const code = { fileName, source, include, compileOnly };
    const build = await within(vm.compileGrader(code, jobDeadline.remaining()), jobDeadline);
    if (build === EXPIRED) return { kind: "error", error: "grading timed out" };
    if (!build.ok) {
      if (build.failure.kind === "host_lost") {
        throw new HostLostError(build.failure.detail ?? "the host process exited");
      }
      return { kind: "error", error: `grader VM failed: ${describeFailure(build.failure)}` };
    }
    if (!build.value.ok) {
      return {
        kind: "error",
        error: `compiling the grader failed: ${truncate(build.value.error, MAX_TEXT)}`,
      };
    }
    const problem = planProblem(build.value.tests);
    if (problem !== null)
      return { kind: "error", error: `compiling the grader failed: ${problem}` };
    return { artifact: build.value.artifact, tests: build.value.tests };
  } finally {
    await stopVm(vm);
  }
}
