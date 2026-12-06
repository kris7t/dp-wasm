/**
 * Checking a compiled grader's plan, whatever runtime compiled it.
 */
import { isExactScore, micropoints, type MinScore, PlannedTest, pointsOf } from "@dp-wasm/protocol";
import * as z from "zod";

import type { Artifact } from "../vm.ts";

/**
 * A grader's tests and the minimum score they must reach together, checked
 * together by {@link checkPlan}, the only way to make one: so a verdict
 * never compares scores against criteria the tests weren't checked with. It
 * owns frozen copies of them, checked as they are kept, so that changing
 * what it was made from changes nothing, and an object of the same shape
 * isn't one.
 */
export class Plan {
  readonly #tests: readonly Readonly<PlannedTest>[];
  readonly #minScore: Readonly<MinScore> | undefined;

  private constructor(tests: PlannedTest[], minScore: MinScore | undefined) {
    this.#tests = Object.freeze(tests.map((test) => Object.freeze(test)));
    this.#minScore = minScore === undefined ? undefined : Object.freeze(minScore);
  }

  get tests(): readonly Readonly<PlannedTest>[] {
    return this.#tests;
  }

  get minScore(): Readonly<MinScore> | undefined {
    return this.#minScore;
  }

  /** See {@link checkPlan}. */
  static check(tests: readonly unknown[], minScore: MinScore | undefined): Checked {
    // Copied before it is checked, so that what is checked is what is kept.
    const minimum = minScore === undefined ? undefined : copyMinScore(minScore);
    const invalid = minimum === undefined ? null : minScoreProblem(minimum);
    if (invalid !== null) return { ok: false, problem: invalid };
    // Parsing copies the tests.
    const planned: PlannedTest[] = [];
    let maxScore = 0n;
    for (const [index, test] of tests.entries()) {
      const parsed = PlannedTest.safeParse(test);
      if (!parsed.success) {
        // Anything may be invalid, `null` and `undefined` too.
        const name: unknown =
          typeof test === "object" && test !== null && "name" in test ? test.name : undefined;
        const which = typeof name === "string" ? `"${name}"` : `number ${String(index + 1)}`;
        return { ok: false, problem: `test ${which} is invalid: ${z.prettifyError(parsed.error)}` };
      }
      planned.push(parsed.data);
      maxScore += micropoints(parsed.data.maxScore);
    }
    if (minimum?.kind === "points" && micropoints(minimum.points) > maxScore) {
      const problem = `the minimum score, ${String(minimum.points)}, is above the grader's maximum, ${String(pointsOf(maxScore))}`;
      return { ok: false, problem };
    }
    if (minimum?.kind === "percent" && maxScore === 0n) {
      const problem = `a minimum score of ${String(minimum.percent)}% means nothing: the grader's tests score no points`;
      return { ok: false, problem };
    }
    return { ok: true, plan: new Plan(planned, minimum) };
  }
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
  return Plan.check(tests, minScore);
}

/** A copy of a minimum score with only its own fields. */
function copyMinScore(minScore: MinScore): MinScore {
  switch (minScore.kind) {
    case "points":
      return { kind: "points", points: minScore.points };
    case "percent":
      return { kind: "percent", percent: minScore.percent };
  }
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
