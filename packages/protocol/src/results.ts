import * as z from "zod";

import { IsolationMode } from "./assignment.ts";

/**
 * Outcome of one test case. Decided by the host, not by the grader, except
 * `grader_error`: the grader reported that it failed in the test (e.g. an
 * exception other than a failed assertion), a mistake to fix in the grader.
 * `timeout` and `crashed` are the student VM's: it ran out of time, or it
 * crashed or was stopped for exceeding its output limit or for an oversized
 * or invalid reply (`detail` says which). `error`: the test couldn't run,
 * which is never the submission's doing (e.g. a host process was lost).
 */
export const TestStatus = z.enum([
  "passed",
  "failed",
  "timeout",
  "grader_timeout",
  "crashed",
  "grader_error",
  "error",
]);
export type TestStatus = z.infer<typeof TestStatus>;

/**
 * Outcome of grading one submission. `input_error`: the submission couldn't
 * be read, so it wasn't graded.
 */
export const JobStatus = z.enum([
  "graded",
  "compile_error",
  "grader_error",
  "infrastructure_error",
  "input_error",
]);
export type JobStatus = z.infer<typeof JobStatus>;

const studentOutput = {
  /** Untrusted text written by the student VM, bounded by the output limit. */
  stdout: z.string().optional(),
  stderr: z.string().optional(),
};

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
  ...studentOutput,
  calls: z.int(),
  /** Elapsed time in student VM requests, as measured by the adapter. */
  studentVmMs: z.number().nonnegative().optional(),
  /** Elapsed wall time from opening the test until it ends. */
  gradingWallMs: z.number().nonnegative().optional(),
  durationMs: z.number(),
});
export type TestResult = z.infer<typeof TestResult>;

export const CompileResult = z.object({
  ok: z.boolean(),
  /** Untrusted text produced in the student VM. */
  diagnostics: z.array(z.string()),
  ...studentOutput,
});
export type CompileResult = z.infer<typeof CompileResult>;

export const JobResult = z.object({
  submission: z.string(),
  status: JobStatus,
  /** Set for `grader_error`, `infrastructure_error` and `input_error`. */
  error: z.string().optional(),
  /**
   * Why the job was graded again, in isolation: a sandbox host process it
   * used was lost. The result is that of the second run.
   */
  retried: z.string().optional(),
  /** How the job's tests were kept apart (see `Isolation`). */
  isolation: z.object({ student: IsolationMode, grader: IsolationMode }).optional(),
  compile: CompileResult,
  /** Output of the grader VMs (truncated); for assignment authors, not students. */
  log: z.string().optional(),
  tests: z.array(TestResult),
  score: z.number(),
  /**
   * The points the job's graders make possible, whether or not their tests
   * ran (e.g. after a compile error), when they were compiled ahead.
   */
  maxScore: z.number(),
  /** Sum of the reported student VM request times for all tests. */
  studentVmMs: z.number().nonnegative().optional(),
  /** Elapsed wall time during grading, after compilation. */
  gradingWallMs: z.number().nonnegative().optional(),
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
