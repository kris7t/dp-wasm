import * as z from "zod";

/** Outcome of one test case. Decided by the host, not by the grader. */
export const TestStatus = z.enum(["passed", "failed", "timeout", "crashed", "error"]);
export type TestStatus = z.infer<typeof TestStatus>;

/** Outcome of grading one submission. */
export const JobStatus = z.enum([
  "graded",
  "compile_error",
  "grader_error",
  "infrastructure_error",
]);
export type JobStatus = z.infer<typeof JobStatus>;

export const TestResult = z.object({
  /** Name of the grader (e.g. `public`, `hidden`) that ran the test. */
  grader: z.string(),
  name: z.string(),
  status: TestStatus,
  /** Clamped to `[0, maxScore]`; 0 unless the grader ended the test normally. */
  score: z.number(),
  maxScore: z.number(),
  /** Written by the grader. */
  feedback: z.string().optional(),
  /** Written by the host, e.g. why a test timed out or crashed. */
  detail: z.string().optional(),
  /**
   * Output of the student VM that was not captured by a call, e.g. from
   * crash reports or background processes (truncated).
   */
  output: z.string().optional(),
  calls: z.int(),
  durationMs: z.number(),
});
export type TestResult = z.infer<typeof TestResult>;

export const CompileResult = z.object({
  ok: z.boolean(),
  /** Untrusted text produced in the student VM. */
  diagnostics: z.array(z.string()),
});
export type CompileResult = z.infer<typeof CompileResult>;

export const JobResult = z.object({
  submission: z.string(),
  status: JobStatus,
  /** Set for `grader_error` and `infrastructure_error`. */
  error: z.string().optional(),
  compile: CompileResult,
  /** Output of the grader VMs (truncated); for assignment authors, not students. */
  log: z.string().optional(),
  tests: z.array(TestResult),
  score: z.number(),
  maxScore: z.number(),
  durationMs: z.number(),
});
export type JobResult = z.infer<typeof JobResult>;

/** Clamps a grader-reported score into `[0, maxScore]`; non-finite scores count as 0. */
export function clampScore(score: number, maxScore: number): number {
  if (!Number.isFinite(score) || !Number.isFinite(maxScore) || maxScore <= 0) {
    return 0;
  }
  return Math.min(Math.max(score, 0), maxScore);
}
