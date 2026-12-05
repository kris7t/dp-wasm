/**
 * Running one grader: each test of its plan in a fresh grader VM, serving its
 * requests with a {@link TestSession}.
 */
import type { TestResult } from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import { type Artifact, HostLostError, type PlannedTest, type Vm } from "../vm.ts";
import { JobExpiredError, type Leases } from "./leases.ts";
import { planProblem } from "./plan.ts";
import type { GraderSource, JobSpec } from "./spec.ts";
import { HOST_LOST, TestSession } from "./test-session.ts";
import { vmOptions } from "./vm-options.ts";
import { describeFailure, stopVm } from "./vm-results.ts";

/** `error`: the grader doesn't compile. */
export type GradeOutcome = { kind: "ok" } | { kind: "error" | "infrastructure"; error: string };

type Build = NonNullable<GraderSource["build"]>;

/**
 * Runs the grader's tests in order, each in a fresh grader VM, and records
 * each: a test whose grader fails or times out is recorded as such, and the
 * next one still runs.
 */
export async function grade(
  leases: Leases,
  spec: JobSpec,
  grader: GraderSource,
  compiled: { artifact: Artifact },
  jobDeadline: Deadline,
  tests: TestResult[],
  log: string[],
): Promise<GradeOutcome> {
  const build = grader.build ?? (await buildGrader(leases, spec, grader, jobDeadline));
  if (!("artifact" in build)) return build;
  for (const [index, planned] of build.tests.entries()) {
    const session = new TestSession({
      leases,
      spec,
      grader: grader.name,
      planned,
      index,
      artifact: compiled.artifact,
      jobDeadline,
      tests,
    });
    const outcome = await gradeTest(leases, spec, build, index, planned, session, jobDeadline, log);
    if (outcome.kind !== "ok") return outcome;
  }
  return { kind: "ok" };
}

async function gradeTest(
  leases: Leases,
  spec: JobSpec,
  build: Build,
  index: number,
  planned: PlannedTest,
  session: TestSession,
  jobDeadline: Deadline,
  log: string[],
): Promise<GradeOutcome> {
  if (jobDeadline.expired) {
    await session.close("Grading timed out.");
    return { kind: "ok" };
  }
  let vm: Vm;
  try {
    vm = await leases.lease(vmOptions("grader", spec.limits));
  } catch (error) {
    if (!(error instanceof JobExpiredError)) throw error;
    await session.close("Grading timed out.");
    return { kind: "ok" };
  }

  // The test's grader deadline runs from beginTest; this one also covers
  // loading the grader before it.
  const graderTimeoutMs = planned.graderTimeoutMs ?? spec.limits.graderTimeoutMs;
  const testDeadline = new Deadline(graderTimeoutMs + spec.limits.loadTimeoutMs);
  try {
    void vm.exited.then((exit) => {
      if (exit.reason === "host_lost") session.loseHost(exit.detail);
    });
    const run = within(
      vm.runGrader(build.artifact, index, session, jobDeadline.remaining()),
      jobDeadline,
      testDeadline,
    );
    const outcome = await Promise.race([run, session.graderTimedOut, session.hostLost]);
    const exited = stopVm(vm);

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
    log.push((await exited)?.output?.map(([, text]) => text).join("") ?? "");

    const lost = session.lost;
    if (lost !== undefined || outcome === HOST_LOST) {
      throw new HostLostError(lost ?? "the host process exited");
    }
    if (session.infrastructureError !== undefined) {
      return { kind: "infrastructure", error: session.infrastructureError };
    }
    return { kind: "ok" };
  } finally {
    testDeadline.cancel();
    vm.dispose();
    await session.close("The grader stopped before ending the test.");
  }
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
