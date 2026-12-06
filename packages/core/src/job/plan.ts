/**
 * Checking a compiled grader's plan, whatever runtime compiled it.
 */
import { isExactScore, micropoints, type MinScore, PlannedTest, pointsOf } from "@dp-wasm/protocol";
import * as z from "zod";

import type { Artifact } from "../vm.ts";

declare const checked: unique symbol;

/**
 * A grader's tests and the minimum score they must reach together, checked
 * together by {@link checkPlan}, the only way to make one: so a verdict
 * never compares scores against criteria the tests weren't checked with.
 */
export interface Plan {
  readonly tests: readonly PlannedTest[];
  readonly minScore?: MinScore | undefined;
  readonly [checked]: true;
}

/** A plan, or why it is unusable. */
export type Checked = { ok: true; plan: Plan } | { ok: false; problem: string };

/**
 * A compiled grader's plan, if its artifact is within the limit, whatever
 * the runtime let through, and its plan usable (see {@link checkPlan}).
 */
export function checkBuild(
  build: { artifact: Artifact; tests: readonly unknown[] },
  minScore: MinScore | undefined,
  artifactBytes: number,
): Checked {
  if (build.artifact.byteLength > artifactBytes) {
    const problem = `the compiled grader is ${String(build.artifact.byteLength)} bytes, above the limit of ${String(artifactBytes)}`;
    return { ok: false, problem };
  }
  return checkPlan(build.tests, minScore);
}

/**
 * A grader's plan, if usable: each test must be one its grader could begin
 * (e.g. a maximum score from 0 to 1,000,000), since the plan's maximum
 * scores make up the job's, also for tests that don't run; and the
 * grader's minimum score must be as exact as scores, one its tests can
 * reach, and mean something.
 */
export function checkPlan(tests: readonly unknown[], minScore: MinScore | undefined): Checked {
  const invalid = minScore === undefined ? null : minScoreProblem(minScore);
  if (invalid !== null) return { ok: false, problem: invalid };
  const planned: PlannedTest[] = [];
  let maxScore = 0n;
  for (const [index, test] of tests.entries()) {
    const parsed = PlannedTest.safeParse(test);
    if (!parsed.success) {
      const name = (test as { name?: unknown }).name;
      const which = typeof name === "string" ? `"${name}"` : `number ${String(index + 1)}`;
      return { ok: false, problem: `test ${which} is invalid: ${z.prettifyError(parsed.error)}` };
    }
    planned.push(parsed.data);
    maxScore += micropoints(parsed.data.maxScore);
  }
  if (minScore?.kind === "points" && micropoints(minScore.points) > maxScore) {
    const problem = `the minimum score, ${String(minScore.points)}, is above the grader's maximum, ${String(pointsOf(maxScore))}`;
    return { ok: false, problem };
  }
  if (minScore?.kind === "percent" && maxScore === 0n) {
    const problem = `a minimum score of ${String(minScore.percent)}% means nothing: the grader's tests score no points`;
    return { ok: false, problem };
  }
  const plan: Omit<Plan, typeof checked> = {
    tests: planned,
    ...(minScore === undefined ? {} : { minScore }),
  };
  // The only place a plan is made.
  return { ok: true, plan: plan as Plan };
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
