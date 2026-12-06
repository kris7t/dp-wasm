/**
 * Checking a compiled grader's plan, whatever runtime compiled it.
 */
import { isExactScore, micropoints, type MinScore, PlannedTest, pointsOf } from "@dp-wasm/protocol";
import * as z from "zod";

import type { Artifact } from "../vm.ts";

/**
 * Why a compiled grader is unusable, or `null`: its artifact must be within
 * the limit, whatever the runtime let through, and its plan usable (see
 * {@link planProblem}).
 */
export function buildProblem(
  build: { artifact: Artifact; tests: readonly unknown[] },
  minScore: MinScore | undefined,
  artifactBytes: number,
): string | null {
  if (build.artifact.byteLength > artifactBytes) {
    return `the compiled grader is ${String(build.artifact.byteLength)} bytes, above the limit of ${String(artifactBytes)}`;
  }
  return planProblem(build.tests, minScore);
}

/**
 * Why a plan is unusable, or `null`: each test must be one its grader could
 * begin (e.g. a maximum score from 0 to 1,000,000), since the plan's maximum
 * scores make up the job's, also for tests that don't run; and the grader's
 * minimum score must be as exact as scores, one its tests can reach, and
 * mean something.
 */
function planProblem(tests: readonly unknown[], minScore?: MinScore): string | null {
  const invalid = minScore === undefined ? null : minScoreProblem(minScore);
  if (invalid !== null) return invalid;
  let maxScore = 0n;
  for (const [index, test] of tests.entries()) {
    const parsed = PlannedTest.safeParse(test);
    if (!parsed.success) {
      const name = (test as { name?: unknown }).name;
      const which = typeof name === "string" ? `"${name}"` : `number ${String(index + 1)}`;
      return `test ${which} is invalid: ${z.prettifyError(parsed.error)}`;
    }
    maxScore += micropoints(parsed.data.maxScore);
  }
  if (minScore?.kind === "points" && micropoints(minScore.points) > maxScore) {
    return `the minimum score, ${String(minScore.points)}, is above the grader's maximum, ${String(pointsOf(maxScore))}`;
  }
  if (minScore?.kind === "percent" && maxScore === 0n) {
    return `a minimum score of ${String(minScore.percent)}% means nothing: the grader's tests score no points`;
  }
  return null;
}

/**
 * Why a minimum score is invalid, or `null`, as the manifest checks it:
 * rounded to a micropoint, a finer one could be met with no points.
 */
function minScoreProblem(minScore: MinScore): string | null {
  switch (minScore.kind) {
    case "points": {
      const { points } = minScore;
      if (points > 0 && points <= 1e6 && isExactScore(points)) return null;
      return `invalid minimum score: ${String(points)} (above 0 and at most 1000000, with at most 6 decimal places)`;
    }
    case "percent": {
      const { percent } = minScore;
      if (percent > 0 && percent <= 100 && isExactScore(percent)) return null;
      return `invalid minimum score: ${String(percent)}% (above 0% and at most 100%, with at most 6 decimal places)`;
    }
  }
}
