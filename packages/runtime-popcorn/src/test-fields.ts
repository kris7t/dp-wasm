import type { PlannedTest } from "@dp-wasm/core";
import { Timeout } from "@dp-wasm/model";
import * as z from "zod";

/**
 * A test as the `Sandbox` library sends it, both in a grader's plan
 * (`compileGrader`'s reply) and when the grader begins it (`beginTest`):
 * snake_case, with the timeouts as the grader script gave them.
 */
export const TestFields = z.object({
  name: z.string(),
  max_score: z.number(),
  required: z.union([z.literal(true), z.number()]).optional(),
  timeout: Timeout.optional(),
  grader_timeout: Timeout.optional(),
});
export type TestFields = z.infer<typeof TestFields>;

/** {@link TestFields} as the core takes them, still to be checked against its limits. */
export function toPlannedTest(test: TestFields): PlannedTest {
  return {
    name: test.name,
    maxScore: test.max_score,
    ...(test.required === undefined ? {} : { required: test.required }),
    ...(test.timeout === undefined ? {} : { timeoutMs: test.timeout }),
    ...(test.grader_timeout === undefined ? {} : { graderTimeoutMs: test.grader_timeout }),
  };
}
