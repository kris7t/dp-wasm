/**
 * Running a job: one attempt, and one more if a host process the first
 * attempt used was lost.
 */
import {
  type CompileResult,
  type Isolation,
  type JobResult,
  type JobStatus,
  sumScores,
  type TestResult,
} from "@dp-wasm/protocol";

import { MAX_LOG } from "../bounds.ts";
import { Deadline, truncate } from "../deadline.ts";
import { HostLostError, type ProcessScope, type VmProvider, type VmRole } from "../vm.ts";
import { compile } from "./compile.ts";
import { grade, GRADING_STOPPED } from "./grade.ts";
import { Leases } from "./leases.ts";
import type { JobSpec } from "./spec.ts";
import { recordUnrunTests } from "./test-session.ts";
import { plansOf, summarize } from "./verdict.ts";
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

/**
 * One attempt, with the provider's VMs for one job if it has them, in host
 * processes of their own where the job's isolation is `process`.
 */
async function attemptFor(
  provider: VmProvider,
  spec: JobSpec,
  retried?: string,
): ReturnType<typeof attempt> {
  if (provider.forJob === undefined) {
    const refused = Object.values(spec.isolation).includes("process")
      ? "process isolation needs a provider that runs VMs in host processes"
      : undefined;
    return attempt(provider, spec, retried, refused);
  }
  const job = provider.forJob(processScopes(spec.isolation));
  try {
    return await attempt(job, spec, retried);
  } finally {
    await job.close();
  }
}

/** Where a job's VMs of each role run, for its isolation. */
function processScopes(isolation: Isolation): Record<VmRole, ProcessScope> {
  const scope = (role: VmRole) => (isolation[role] === "process" ? "vm" : "job");
  return { student: scope("student"), grader: scope("grader") };
}

/**
 * A job's result, or, if a host process was lost, why (and a result to
 * report if final). An attempt `refused` reports why as an infrastructure
 * error.
 */
async function attempt(
  provider: VmProvider,
  spec: JobSpec,
  retried?: string,
  refused?: string,
): Promise<{ result: JobResult; lost?: string }> {
  const started = performance.now();
  const jobDeadline = new Deadline(spec.limits.jobTimeoutMs);
  const tests: TestResult[] = [];
  const plans = plansOf(spec.graders);
  const log: string[] = [];
  let compileResult: CompileResult = { ok: false, diagnostics: [] };
  let gradingStarted: number | undefined;
  const finish = (status: JobStatus, compile: CompileResult, error?: string): JobResult => {
    const finished = performance.now();
    // Once grading started, every planned test is recorded, also of the
    // graders that didn't get to run.
    if (gradingStarted !== undefined) {
      for (const { name } of spec.graders) {
        const plan = plans.get(name);
        if (plan !== undefined) recordUnrunTests(tests, name, plan.tests, GRADING_STOPPED);
      }
    }
    const { graders, verdict } = summarize(spec.graders, { status, error, plans, tests });
    return {
      submission: spec.submission,
      status,
      ...(error === undefined ? {} : { error }),
      ...(retried === undefined ? {} : { retried }),
      isolation: { ...spec.isolation },
      compile,
      ...(log.length === 0 ? {} : { log: truncate(log.join(""), MAX_LOG) }),
      tests,
      score: sumScores(tests.map((t) => t.score)),
      // From the graders' plans, so that a submission that doesn't compile,
      // or a job that ends early, is still out of all of their points.
      maxScore: sumScores(graders.map((g) => g.maxScore)),
      graders,
      verdict,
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
    if (refused !== undefined) {
      return { result: finish("infrastructure_error", compileResult, refused) };
    }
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
        plans,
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
