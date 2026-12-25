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
} from "@dp-wasm/model";

import { MAX_LOG } from "../bounds.ts";
import { type Clock, Deadline, systemClock, truncate } from "../deadline.ts";
import {
  describeLosses,
  HostLostError,
  type ProcessScope,
  TeardownError,
  type VmProvider,
  type VmRole,
} from "../vm.ts";
import { compile } from "./compile.ts";
import { grade, GRADING_STOPPED } from "./grade.ts";
import { type Cleanup, Leases } from "./leases.ts";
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
export async function runJob(
  provider: VmProvider,
  spec: JobSpec,
  clock: Clock = systemClock,
): Promise<JobResult> {
  const first = await attemptFor(provider, spec, clock);
  if (first.lost === undefined) return first.result;

  const second = await attemptFor(provider, spec, clock, first.lost);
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
  clock: Clock,
  retried?: string,
): ReturnType<typeof attempt> {
  if (provider.forJob === undefined) {
    const refused = Object.values(spec.isolation).includes("process")
      ? "process isolation needs a provider that runs VMs in host processes"
      : undefined;
    return attempt(provider, spec, clock, retried, refused);
  }
  const job = provider.forJob(processScopes(spec.isolation));
  // Which closes it, and never throws.
  return attempt(job, spec, clock, retried, undefined, () => job.close());
}

/** Where a job's VMs of each role run, for its isolation. */
function processScopes(isolation: Isolation): Record<VmRole, ProcessScope> {
  const scope = (role: VmRole) => (isolation[role] === "process" ? "vm" : "job");
  return { student: scope("student"), grader: scope("grader") };
}

/** How an attempt ended, before its VMs are released. */
interface Ending {
  status: JobStatus;
  compile: CompileResult;
  error?: string | undefined;
  /** Why a host process was lost, if one was. */
  lost?: string | undefined;
}

/**
 * A job's result, or, if a host process was lost, why (and a result to
 * report if final). An attempt `refused` reports why as an infrastructure
 * error. The result is final only once the job's VMs are stopped and
 * `close` has released what they held: if that fails, so does the job.
 */
async function attempt(
  provider: VmProvider,
  spec: JobSpec,
  clock: Clock,
  retried: string | undefined,
  refused?: string,
  close: () => Promise<void> = () => Promise.resolve(),
): Promise<{ result: JobResult; lost?: string }> {
  const started = clock.now();
  const jobDeadline = new Deadline(spec.limits.jobTimeoutMs, undefined, clock);
  const tests: TestResult[] = [];
  const plans = plansOf(spec.graders);
  const log: string[] = [];
  let compileResult: CompileResult = { ok: false, diagnostics: [] };
  let gradingStarted: number | undefined;
  const finish = (status: JobStatus, compile: CompileResult, error?: string): JobResult => {
    const finished = clock.now();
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

  const leases = new Leases(provider, spec.runtime, { deadline: jobDeadline, release: close });
  // Compiling gets a VM of its own: tests don't run in it.
  const students = new VmPool({
    leases,
    vmOptions: vmOptions("student", spec.limits),
    mode: spec.isolation.student,
    recycleTimeoutMs: spec.limits.loadTimeoutMs,
    jobDeadline,
  });
  const run = async (): Promise<Ending> => {
    try {
      if (refused !== undefined) {
        return { status: "infrastructure_error", compile: compileResult, error: refused };
      }
      // The caller may have read only the first `maxBytes + 1` bytes.
      if (new TextEncoder().encode(spec.source).byteLength > spec.maxBytes) {
        const message = `The submission exceeds the limit of ${String(spec.maxBytes)} bytes.`;
        return {
          status: "compile_error",
          compile: { ok: false, diagnostics: [{ severity: "error", message }] },
        };
      }

      const compiled = await compile(leases, spec, jobDeadline);
      compileResult = compiled.result;
      if (!compiled.ok) return { status: "compile_error", compile: compiled.result };

      gradingStarted = clock.now();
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
          return { status: "infrastructure_error", compile: compiled.result, error: outcome.error };
        }
        if (outcome.kind === "error") {
          const error = `${grader.name}: ${outcome.error}`;
          return { status: "grader_error", compile: compiled.result, error };
        }
      }
      return { status: "graded", compile: compiled.result };
    } catch (error) {
      const detail = describeError(error);
      const lost = error instanceof HostLostError ? error.message : undefined;
      return { status: "infrastructure_error", compile: compileResult, error: detail, lost };
    }
  };

  const ending = await run();
  let cleanup: Cleanup;
  try {
    // For the output of the VM kept for a next test.
    await students.close();
  } finally {
    cleanup = await leases.close();
  }
  jobDeadline.cancel();
  const final = judge(ending, cleanup);
  const result = finish(final.status, final.compile, final.error);
  return final.lost === undefined ? { result } : { result, lost: final.lost };
}

/**
 * How the attempt ended, once how its VMs ended and whether what they held
 * was released is known (see `Cleanup`), which decides last: a job whose
 * host was lost is graded again only if all was released, and one whose
 * cleanup failed fails, however it went.
 */
function judge(ending: Ending, cleanup: Cleanup): Ending {
  switch (cleanup.kind) {
    case "clean":
      return ending;
    case "lost": {
      if (ending.lost !== undefined) return ending;
      const lost = describeLosses(cleanup.losses);
      return {
        status: "infrastructure_error",
        compile: ending.compile,
        error: `Lost ${lost}.`,
        lost,
      };
    }
    case "failed":
      return {
        status: "infrastructure_error",
        compile: ending.compile,
        error: `The job's VMs couldn't be torn down: ${cleanup.detail}.`,
      };
  }
}

/** An attempt's failure, as its result's `error`. */
function describeError(error: unknown): string {
  if (error instanceof HostLostError) return `Lost ${error.message}.`;
  if (error instanceof TeardownError)
    return `The job's VMs couldn't be torn down: ${error.message}.`;
  return String(error);
}
