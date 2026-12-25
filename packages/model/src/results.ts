import * as z from "zod";

import { IsolationMode } from "./assignment.ts";
import { ExactScore } from "./score.ts";

/**
 * What a test must achieve for its grader to pass (see `Verdict`): `true`
 * to pass, or a score to reach, at most the test's maximum.
 */
export const Required = z.union([z.literal(true), ExactScore.positive().max(1e6)]);
export type Required = z.infer<typeof Required>;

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
  /** What the test must achieve for its grader to pass, if anything. */
  required: Required.optional(),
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

/** Lines count from 1; columns from 0, in UTF-16 code units. */
export const SourcePosition = z.strictObject({
  line: z.int().positive(),
  column: z.int().nonnegative(),
});
export type SourcePosition = z.infer<typeof SourcePosition>;

export const Severity = z.enum(["error", "warning", "info", "hint"]);
export type Severity = z.infer<typeof Severity>;

/**
 * What a diagnostic is about, such as `undefined foo/1`, for the editor to tell
 * that the compiler and the language VM found the same problem. Each runtime
 * has its own.
 */
export const DiagnosticCode = z.string().max(200);

/**
 * What the compiler says of the submission: untrusted, as it comes from the
 * student VM. Or why the host refused it.
 */
export const CompileDiagnostic = z.strictObject({
  message: z.string(),
  /** Missing if only the message tells, as Elixir's does. */
  severity: Severity.optional(),
  /** Where in the submission. Missing if it isn't about one place, or if only the message tells. */
  from: SourcePosition.optional(),
  /** Missing if the compiler only tells where it starts. */
  to: SourcePosition.optional(),
  code: DiagnosticCode.optional(),
});
export type CompileDiagnostic = z.infer<typeof CompileDiagnostic>;

export const CompileResult = z.object({
  ok: z.boolean(),
  /** Errors and warnings. */
  diagnostics: z.array(CompileDiagnostic),
  ...studentOutput,
});
export type CompileResult = z.infer<typeof CompileResult>;

/**
 * Whether a submission meets a grader's criteria (its required tests), or
 * all selected graders' together. `error`: a test's outcome wasn't the
 * submission's (the grader failed, or the test couldn't run), so there is no
 * verdict to give, whatever the criteria. `none`: there are no criteria.
 */
export const Verdict = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("passed") }),
  z.object({ kind: z.literal("failed"), reasons: z.array(z.string()) }),
  z.object({ kind: z.literal("error"), reasons: z.array(z.string()) }),
  z.object({ kind: z.literal("none") }),
]);
export type Verdict = z.infer<typeof Verdict>;

/** One grader's part of a job's result. */
export const GraderSummary = z.object({
  name: z.string(),
  score: z.number(),
  /** The points the grader's tests make possible, also those that didn't run. */
  maxScore: z.number(),
  verdict: Verdict,
});
export type GraderSummary = z.infer<typeof GraderSummary>;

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
  /** Each selected grader's score and verdict, in order. */
  graders: z.array(GraderSummary),
  /** The graders' verdicts together: `error` if any is, else `failed` if any is. */
  verdict: Verdict,
  /** Sum of the reported student VM request times for all tests. */
  studentVmMs: z.number().nonnegative().optional(),
  /** Elapsed wall time during grading, after compilation. */
  gradingWallMs: z.number().nonnegative().optional(),
  durationMs: z.number(),
});
export type JobResult = z.infer<typeof JobResult>;
