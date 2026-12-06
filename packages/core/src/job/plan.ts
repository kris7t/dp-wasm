/**
 * Checking a compiled grader's plan, whatever runtime compiled it.
 */
import { micropoints, type MinScore, PlannedTest, pointsOf } from "@dp-wasm/protocol";
import * as z from "zod";

/**
 * Why a plan is unusable, or `null`: each test must be one its grader could
 * begin (e.g. a maximum score from 0 to 1,000,000), since the plan's maximum
 * scores make up the job's, also for tests that don't run; and the grader's
 * minimum score must be one its tests can reach, and mean something.
 */
export function planProblem(tests: readonly unknown[], minScore?: MinScore): string | null {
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
