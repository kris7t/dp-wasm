/**
 * Whether a submission meets its graders' criteria: each grader's verdict
 * on its required tests and its minimum score, and the job's from all of
 * them.
 */
import {
  type GraderSummary,
  type JobStatus,
  micropoints,
  type MinScore,
  pointsOf,
  sumMicropoints,
  type TestResult,
  type TestStatus,
  type Verdict,
} from "@dp-wasm/protocol";

import type { Plan } from "./plan.ts";
import type { Grader } from "./spec.ts";

/** Each grader's plan, by name; a grader without one wasn't compiled. */
export type GraderPlans = ReadonlyMap<string, Plan>;

/** What a job's verdicts are computed from. */
export interface JobOutcome {
  status: JobStatus;
  /** Why the job failed, for the statuses that say so. */
  error?: string | undefined;
  /** The plans of the graders compiled ahead of the job or in it. */
  plans: GraderPlans;
  tests: readonly TestResult[];
}

/** The plans of the graders compiled ahead of a job. */
export function plansOf(graders: readonly Grader[]): Map<string, Plan> {
  return new Map(
    graders.flatMap((grader) => (grader.kind === "compiled" ? [[grader.name, grader.plan]] : [])),
  );
}

/**
 * Each grader's score and verdict, in the order of `graders`, and the job's
 * verdict from them. The criteria come from the graders' plans, checked
 * with their tests.
 */
export function summarize(
  graders: readonly Pick<Grader, "name">[],
  job: JobOutcome,
): { graders: GraderSummary[]; verdict: Verdict } {
  const summaries = graders.map(({ name }) => summarizeGrader(name, job));
  const errors = summaries.flatMap(({ name, verdict }) =>
    verdict.kind === "error" ? verdict.reasons.map((reason) => `${name}: ${reason}`) : [],
  );
  const jobError = JOB_ERRORS.has(job.status) ? [job.error ?? job.status] : [];
  if (jobError.length > 0 || errors.length > 0) {
    return { graders: summaries, verdict: { kind: "error", reasons: [...jobError, ...errors] } };
  }
  const failures = summaries.flatMap(({ name, verdict }) =>
    verdict.kind === "failed" ? verdict.reasons.map((reason) => `${name}: ${reason}`) : [],
  );
  const verdict: Verdict =
    failures.length > 0
      ? { kind: "failed", reasons: failures }
      : summaries.some(({ verdict }) => verdict.kind === "passed")
        ? { kind: "passed" }
        : { kind: "none" };
  return { graders: summaries, verdict };
}

/** Job statuses that mean the job wasn't graded as planned. */
const JOB_ERRORS: ReadonlySet<JobStatus> = new Set([
  "grader_error",
  "infrastructure_error",
  "input_error",
]);

/** Test outcomes that weren't the submission's doing. */
const NOT_THE_SUBMISSIONS: Readonly<Partial<Record<TestStatus, string>>> = {
  grader_error: "failed in the grader",
  grader_timeout: "timed out in the grader",
  error: "couldn't run",
};

/** Why a test the submission decided didn't pass. */
const NOT_PASSED: Readonly<Partial<Record<TestStatus, string>>> = {
  failed: "failed",
  timeout: "timed out",
  crashed: "crashed",
};

/**
 * A grader's score and verdict. Any error, in any of its tests, means there
 * is no verdict to give: an error isn't the submission's doing, and might
 * have hidden what it did.
 */
function summarizeGrader(name: string, job: JobOutcome): GraderSummary {
  const results = job.tests.filter((test) => test.grader === name);
  const plan = job.plans.get(name);
  const score = sumMicropoints(results.map((test) => test.score));
  // Out of all of its planned points, also if not all of its tests ran.
  const maxScore = sumMicropoints((plan?.tests ?? results).map((test) => test.maxScore));
  const summary = (verdict: Verdict): GraderSummary => ({
    name,
    score: pointsOf(score),
    maxScore: pointsOf(maxScore),
    verdict,
  });

  if (plan === undefined) {
    return summary({ kind: "error", reasons: ["its tests are unknown: it wasn't compiled"] });
  }
  const submissionCompiled = job.status !== "compile_error";
  const errors = results.flatMap((test) => {
    const why = NOT_THE_SUBMISSIONS[test.status];
    return why === undefined ? [] : [`test "${test.name}" ${why}`];
  });
  // Recorded in the order of the plan, so the missing ones are the last.
  const missing = submissionCompiled ? plan.tests.length - results.length : 0;
  if (missing > 0) errors.push(`${String(missing)} of its tests didn't run`);
  if (errors.length > 0) return summary({ kind: "error", reasons: errors });

  const { minScore } = plan;
  if (minScore === undefined && !plan.tests.some((test) => test.required !== undefined)) {
    return summary({ kind: "none" });
  }
  if (!submissionCompiled) {
    return summary({ kind: "failed", reasons: ["the submission didn't compile"] });
  }
  const failures = results.flatMap((test) => {
    const failure = requirementFailure(test);
    return failure === undefined ? [] : [failure];
  });
  const short = minScore === undefined ? undefined : minScoreFailure(score, maxScore, minScore);
  if (short !== undefined) failures.push(short);
  return summary(failures.length > 0 ? { kind: "failed", reasons: failures } : { kind: "passed" });
}

/**
 * Why a grader's score doesn't reach its minimum, if it doesn't; scores in
 * micropoints. A percentage is as exact as a score, so `score / maxScore >=
 * percent / 100` is compared exactly, as `score * 100 >= percent * maxScore`
 * in micropoints.
 */
function minScoreFailure(score: bigint, maxScore: bigint, minScore: MinScore): string | undefined {
  switch (minScore.kind) {
    case "points":
      if (score >= micropoints(minScore.points)) return undefined;
      return `scored ${String(pointsOf(score))}, below the minimum of ${String(minScore.points)}`;
    case "percent": {
      if (score * micropoints(100) >= micropoints(minScore.percent) * maxScore) return undefined;
      // Rounded down to as many decimal places as a minimum may have, so
      // never shown as reaching the minimum it is below.
      const percent = pointsOf((score * micropoints(100)) / maxScore);
      return (
        `scored ${String(percent)}% (${String(pointsOf(score))} of ${String(pointsOf(maxScore))}), ` +
        `below the minimum of ${String(minScore.percent)}%`
      );
    }
  }
}

/** Why a test the submission decided doesn't meet its requirement, if it doesn't. */
function requirementFailure(test: TestResult): string | undefined {
  const { required } = test;
  if (required === undefined) return undefined;
  if (required === true) {
    if (test.status === "passed") return undefined;
    return `required test "${test.name}" ${NOT_PASSED[test.status] ?? test.status}`;
  }
  if (micropoints(test.score) >= micropoints(required)) return undefined;
  return `required test "${test.name}" scored ${String(test.score)} of the ${String(required)} required`;
}
