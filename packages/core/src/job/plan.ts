/**
 * Checking a compiled grader's plan, whatever runtime compiled it.
 */
import { PlannedTest } from "@dp-wasm/protocol";
import * as z from "zod";

/**
 * Why a plan is unusable, or `null`: each test must be one its grader could
 * begin (e.g. a maximum score from 0 to 1,000,000), since the plan's maximum
 * scores make up the job's, also for tests that don't run.
 */
export function planProblem(tests: readonly unknown[]): string | null {
  for (const [index, test] of tests.entries()) {
    const parsed = PlannedTest.safeParse(test);
    if (!parsed.success) {
      const name = (test as { name?: unknown }).name;
      const which = typeof name === "string" ? `"${name}"` : `number ${String(index + 1)}`;
      return `test ${which} is invalid: ${z.prettifyError(parsed.error)}`;
    }
  }
  return null;
}
