/**
 * Checking a compiled grader's plan, whatever runtime compiled it.
 */
import { micropoints, MinScore, pointsOf } from "@dp-wasm/model";
import * as z from "zod";

import { PlannedTest } from "../grader.ts";
import { graderArtifactSize, type Artifact } from "../vm.ts";

/**
 * A grader's tests and the minimum score they must reach together, checked
 * together by {@link checkPlan}, the only way to make one: so a verdict
 * never compares scores against criteria the tests weren't checked with. It
 * owns frozen copies of them, checked as they are kept, so that changing
 * what it was made from changes nothing, and an object of the same shape
 * isn't one.
 */
export class Plan {
  readonly #tests: readonly PlannedTest[];
  readonly #minScore: MinScore | undefined;

  private constructor(tests: PlannedTest[], minScore: MinScore | undefined) {
    this.#tests = Object.freeze(tests.map((test) => Object.freeze(test)));
    this.#minScore = minScore === undefined ? undefined : Object.freeze(minScore);
  }

  get tests(): readonly PlannedTest[] {
    return this.#tests;
  }

  get minScore(): MinScore | undefined {
    return this.#minScore;
  }

  /** See {@link checkPlan}. */
  static check(tests: readonly unknown[], minScore: z.input<typeof MinScore> | undefined): Checked {
    // Parsing copies it, so that what is checked is what is kept.
    let minimum: MinScore | undefined;
    if (minScore !== undefined) {
      const parsed = MinScore.safeParse(minScore);
      if (!parsed.success) return { ok: false, problem: firstProblem(parsed.error) };
      minimum = parsed.data;
    }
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
  build: {
    artifact: Artifact;
    modules?: readonly Uint8Array[] | undefined;
    tests: readonly unknown[];
  },
  minScore: z.input<typeof MinScore> | undefined,
  artifactBytes: number,
): Checked {
  const size = graderArtifactSize(build.artifact, build.modules);
  if (size > artifactBytes) {
    const problem = `the compiled grader is ${String(size)} bytes, above the limit of ${String(artifactBytes)}`;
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
export function checkPlan(
  tests: readonly unknown[],
  minScore: z.input<typeof MinScore> | undefined,
): Checked {
  return Plan.check(tests, minScore);
}

/** The message of an error's first issue, e.g. a minimum score's (see `MinScore`). */
function firstProblem(error: z.ZodError): string {
  return error.issues[0]?.message ?? z.prettifyError(error);
}
