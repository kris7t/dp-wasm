/** Outcome of one test case. Decided by the host, not by the grader. */
export type TestStatus = "passed" | "failed" | "timeout" | "crashed" | "error";

/** Outcome of grading one submission. */
export type JobStatus = "graded" | "compile_error" | "grader_error" | "infrastructure_error";

export interface TestResult {
  name: string;
  status: TestStatus;
  /** Clamped to `[0, maxScore]`. */
  score: number;
  maxScore: number;
  feedback?: string;
  /** Student VM output captured by the host during the test (truncated). */
  output?: string;
  calls: number;
  durationMs: number;
}

export interface CompileResult {
  ok: boolean;
  /** Untrusted text produced in the student VM. */
  diagnostics: string[];
}

export interface JobResult {
  submission: string;
  status: JobStatus;
  compile: CompileResult;
  tests: TestResult[];
  score: number;
  maxScore: number;
  durationMs: number;
}

/** Clamps a grader-reported score into `[0, maxScore]`; non-finite scores count as 0. */
export function clampScore(score: number, maxScore: number): number {
  if (!Number.isFinite(score) || !Number.isFinite(maxScore) || maxScore <= 0) {
    return 0;
  }
  return Math.min(Math.max(score, 0), maxScore);
}
