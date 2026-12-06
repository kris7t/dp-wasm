/**
 * Running a job: one attempt, and one more if a host process the first
 * attempt used was lost.
 */
import type { CompileResult, JobResult, JobStatus, TestResult } from "@dp-wasm/protocol";

import { MAX_LOG } from "../bounds.ts";
import { Deadline, truncate } from "../deadline.ts";
import { HostLostError, type VmProvider } from "../vm.ts";
import { compile } from "./compile.ts";
import { grade, GRADING_STOPPED } from "./grade.ts";
import { Leases } from "./leases.ts";
import type { JobSpec } from "./spec.ts";
import { recordUnrunTests } from "./test-session.ts";
import { vmOptions } from "./vm-options.ts";
import { VmPool } from "./vm-pool.ts";

/**
 * Grades one submission. Never throws; failures are reported in the result.
 *
 * Each attempt uses the provider's {@link VmProvider.forJob} VMs when it has
 * them. If a sandbox host process the job uses is lost, the job is graded
 * again from scratch on fresh ones; losing one again is an
 * `infrastructure_error` for review.
 */
export async function runJob(provider: VmProvider, spec: JobSpec): Promise<JobResult> {
  const first = await attemptFor(provider, spec);
  if (first.lost === undefined) return first.result;

  const second = await attemptFor(provider, spec, first.lost);
  if (second.lost === undefined) return second.result;
  return {
    ...second.result,
    error: `Lost a host process twice, the second time ${second.lost}.`,
  };
}

/** One attempt, with the provider's VMs for one job if it has them. */
async function attemptFor(
  provider: VmProvider,
  spec: JobSpec,
  retried?: string,
): ReturnType<typeof attempt> {
  const job = provider.forJob?.() ?? provider;
  try {
    return await attempt(job, spec, retried);
  } finally {
    if (job !== provider) await job.close();
  }
}

/** A job's result, or, if a host process was lost, why (and a result to report if final). */
async function attempt(
  provider: VmProvider,
  spec: JobSpec,
  retried?: string,
): Promise<{ result: JobResult; lost?: string }> {
  const started = performance.now();
  const jobDeadline = new Deadline(spec.limits.jobTimeoutMs);
  const tests: TestResult[] = [];
  const log: string[] = [];
  let compileResult: CompileResult = { ok: false, diagnostics: [] };
  let gradingStarted: number | undefined;
  const finish = (status: JobStatus, compile: CompileResult, error?: string): JobResult => {
    const finished = performance.now();
    // Once grading started, every planned test is recorded, also of the
    // graders that didn't get to run.
    if (gradingStarted !== undefined) {
      for (const grader of spec.graders) {
        if (grader.build !== undefined) {
          recordUnrunTests(tests, grader.name, grader.build.tests, GRADING_STOPPED);
        }
      }
    }
    return {
      submission: spec.submission,
      status,
      ...(error === undefined ? {} : { error }),
      ...(retried === undefined ? {} : { retried }),
      isolation: { ...spec.isolation },
      compile,
      ...(log.length === 0 ? {} : { log: truncate(log.join(""), MAX_LOG) }),
      tests,
      score: tests.reduce((sum, t) => sum + t.score, 0),
      maxScore: possiblePoints(spec, tests),
      studentVmMs: tests.reduce((sum, t) => sum + (t.studentVmMs ?? 0), 0),
      gradingWallMs: gradingStarted === undefined ? 0 : Math.round(finished - gradingStarted),
      durationMs: Math.round(finished - started),
    };
  };

  const leases = new Leases(provider, spec.runtime, jobDeadline);
  // Compiling gets a VM of its own: tests don't run in it.
  const students = new VmPool({
    leases,
    vmOptions: vmOptions("student", spec.limits),
    mode: spec.isolation.student,
    recycleTimeoutMs: spec.limits.loadTimeoutMs,
    jobDeadline,
  });
  try {
    // The caller may have read only the first `maxBytes + 1` bytes.
    if (new TextEncoder().encode(spec.source).byteLength > spec.maxBytes) {
      return {
        result: finish("compile_error", {
          ok: false,
          diagnostics: [`The submission exceeds the limit of ${String(spec.maxBytes)} bytes.`],
        }),
      };
    }

    const compiled = await compile(leases, spec, jobDeadline);
    compileResult = compiled.result;
    if (!compiled.ok) return { result: finish("compile_error", compiled.result) };

    gradingStarted = performance.now();
    for (const grader of spec.graders) {
      const outcome = await grade(
        leases,
        spec,
        grader,
        compiled,
        students,
        jobDeadline,
        tests,
        log,
      );
      if (outcome.kind === "infrastructure") {
        return { result: finish("infrastructure_error", compiled.result, outcome.error) };
      }
      if (outcome.kind === "error") {
        const error = `${grader.name}: ${outcome.error}`;
        return { result: finish("grader_error", compiled.result, error) };
      }
    }
    return { result: finish("graded", compiled.result) };
  } catch (error) {
    if (error instanceof HostLostError) {
      const detail = `Lost ${error.message}.`;
      return { result: finish("infrastructure_error", compileResult, detail), lost: error.message };
    }
    return { result: finish("infrastructure_error", compileResult, String(error)) };
  } finally {
    await students.close();
    jobDeadline.cancel();
  }
}

/**
 * The points a job's graders make possible: from their plans when they were
 * compiled ahead, so that a submission that doesn't compile, or a job that
 * ends early, is still out of all of them; otherwise from the tests recorded
 * (a grader compiled in the job records all of its tests once compiled).
 */
function possiblePoints(spec: JobSpec, tests: TestResult[]): number {
  let points = 0;
  for (const grader of spec.graders) {
    if (grader.build === undefined) return tests.reduce((sum, t) => sum + t.maxScore, 0);
    points += grader.build.tests.reduce((sum, t) => sum + t.maxScore, 0);
  }
  return points;
}
