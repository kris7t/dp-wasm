/**
 * What dp-grade prints on stderr: a line per submission, and for a single
 * submission, a line per test that didn't fully pass. Text from the
 * submission, its grading and its path is escaped for the terminal.
 */
import type { CompileResult, JobResult, TestResult } from "@dp-wasm/model";

import { forTerminal } from "./terminal.ts";

export interface SummaryOptions {
  /** Width of the submission column, escaped for the terminal. */
  width: number;
  /** The tests of the selected graders, as compiled. */
  plannedTests: number;
}

/** One line for a submission: its outcome, score, time and what stands out. */
export function summary(result: JobResult, { width, plannedTests }: SummaryOptions): string {
  const score = `${String(result.score)}/${String(result.maxScore)}`;
  const seconds = (result.durationMs / 1000).toFixed(1);
  const verdict = result.verdict.kind === "none" ? "" : `, verdict: ${result.verdict.kind}`;
  const retried = result.retried === undefined ? "" : ` (graded again: ${result.retried})`;
  return [
    forTerminal(result.submission).padEnd(width),
    result.status.padEnd(20),
    score.padStart(7),
    `${seconds.padStart(5)}s`,
    forTerminal(`${notes(result, plannedTests)}${verdict}${retried}`),
  ].join("  ");
}

function notes(result: JobResult, plannedTests: number): string {
  if (result.status === "graded") {
    const { tests } = result;
    const passed = tests.filter((t) => t.status === "passed").length;
    const partial = tests.filter((t) => t.status === "failed" && t.score > 0).length;
    const count = (status: TestResult["status"], what: string) => {
      const n = tests.filter((t) => t.status === status).length;
      return n === 0 ? [] : [`${String(n)} ${what}`];
    };
    return [
      `${String(passed)}/${String(tests.length)} tests passed`,
      ...(partial === 0 ? [] : [`${String(partial)} with partial credit`]),
      ...count("grader_error", "failed in the grader"),
      ...count("grader_timeout", "timed out in the grader"),
      ...count("error", "couldn't run"),
    ].join(", ");
  }
  const reason = firstLine(result.error ?? compileReason(result.compile));
  if (result.status === "compile_error") {
    return `0 of ${String(plannedTests)} tests run: ${reason}`;
  }
  return reason;
}

/** Lines of a test's explanation shown at most. */
const MAX_LINES = 8;

/**
 * Lines for each test that didn't fully pass, with its score and why: the
 * grader's feedback (e.g. a failed assertion's message) when it failed the
 * test, otherwise what the host saw (e.g. a timeout) or the grader's own
 * error, with where in the grader it happened. Then why the verdict is
 * `failed` or `error`.
 */
export function details(result: JobResult): string[] {
  const failing = result.tests.filter((t) => t.status !== "passed");
  const width = Math.max(0, ...failing.map((t) => label(t).length));
  const { verdict } = result;
  const reasons =
    verdict.kind === "failed" || verdict.kind === "error"
      ? verdict.reasons.map((reason) => `  verdict ${verdict.kind}: ${forTerminal(reason)}`)
      : [];
  const tests = failing.flatMap((test) => {
    const score = `${String(test.score)}/${String(test.maxScore)}`;
    const status = test.status === "failed" ? "" : `${test.status}: `;
    const why = test.status === "failed" ? test.feedback : (test.detail ?? test.feedback);
    const [first = "", ...rest] = (why ?? "").trim().split("\n").slice(0, MAX_LINES);
    return [
      `  ${label(test).padEnd(width)}  ${score.padStart(7)}  ${status}${forTerminal(first)}`,
      ...rest.map((line) => `      ${forTerminal(line.trimStart())}`),
    ];
  });
  return [...tests, ...reasons];
}

function label(test: TestResult): string {
  return forTerminal(`${test.grader}: ${test.name}`);
}

/**
 * Test outcomes the submission didn't decide: the grader failed, ran out of
 * its own time, or the test couldn't run (e.g. its grader VM was lost, or
 * the job ran out of time). A student VM's timeout or crash is the
 * submission's.
 */
const NOT_THE_SUBMISSIONS: ReadonlySet<TestResult["status"]> = new Set([
  "grader_error",
  "grader_timeout",
  "error",
]);

/**
 * Whether a result needs someone to look at the grading rather than the
 * submission: the infrastructure failed, the submission couldn't be read,
 * or a test's outcome wasn't the submission's doing.
 */
export function needsReview(result: JobResult): boolean {
  return (
    result.status === "infrastructure_error" ||
    result.status === "input_error" ||
    result.tests.some((t) => NOT_THE_SUBMISSIONS.has(t.status))
  );
}

/** As compilers write it, with columns from 1. */
function compileReason({ diagnostics }: CompileResult): string {
  const first = diagnostics.find(({ severity }) => severity === "error") ?? diagnostics[0];
  if (first === undefined) return "";
  const { from, message } = first;
  return from ? `${String(from.line)}:${String(from.column + 1)}: ${message}` : message;
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? "";
}
