/**
 * Running a job: one attempt, and one more on isolated host processes if a
 * host process the first attempt used was lost.
 */
import type { CompileResult, JobResult, JobStatus, TestResult } from "@dp-wasm/protocol";

import { MAX_LOG } from "../bounds.ts";
import { Deadline, truncate } from "../deadline.ts";
import { HostLostError, type VmProvider } from "../vm.ts";
import { compile } from "./compile.ts";
import { grade } from "./grade.ts";
import { Leases } from "./leases.ts";
import type { JobSpec } from "./spec.ts";

/**
 * Grades one submission. Never throws; failures are reported in the result.
 *
 * If a sandbox host process the job uses is lost (it may have died for
 * another job sharing it), the job is graded again from scratch, on
 * {@link VmProvider.isolated} host processes when the provider has them.
 * Losing a host again, while grading only this submission, is an
 * `infrastructure_error` for review.
 */
export async function runJob(provider: VmProvider, spec: JobSpec): Promise<JobResult> {
  const first = await attempt(provider, spec);
  if (first.lost === undefined) return first.result;

  const isolated = provider.isolated?.() ?? provider;
  try {
    const second = await attempt(isolated, spec, first.lost);
    if (second.lost === undefined) return second.result;
    return {
      ...second.result,
      error:
        "A sandbox host process was lost twice, the second time while grading only " +
        `this submission: ${second.lost}`,
    };
  } finally {
    if (isolated !== provider) await isolated.close();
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
    return {
      submission: spec.submission,
      status,
      ...(error === undefined ? {} : { error }),
      ...(retried === undefined ? {} : { retried }),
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

  const leases = new Leases(provider, spec.runtime, jobDeadline);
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
      const outcome = await grade(leases, spec, grader, compiled, jobDeadline, tests, log);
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
      const detail = `A sandbox host process was lost: ${error.message}`;
      return { result: finish("infrastructure_error", compileResult, detail), lost: error.message };
    }
    return { result: finish("infrastructure_error", compileResult, String(error)) };
  } finally {
    jobDeadline.cancel();
  }
}
