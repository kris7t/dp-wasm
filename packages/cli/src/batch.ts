/**
 * Grading a batch of submissions, some at a time, into results in the order
 * of the submissions. A submission that can't be read gets an `input_error`
 * result and the others are still graded, so that the report is complete;
 * only stopping the batch leaves submissions out.
 */
import { type CompiledGrader, plansOf, summarize } from "@dp-wasm/core";
import { type JobResult, sumScores } from "@dp-wasm/model";
import type { ProcessPool } from "@dp-wasm/node";

import { needsReview } from "./report.ts";
import { jsonForTerminal } from "./terminal.ts";

export interface Batch {
  /** The submissions, identified by their paths. */
  files: string[];
  /** Submissions graded at the same time. */
  concurrency: number;
  /** The selected graders, compiled, whose verdicts a submission that can't be read gets. */
  graders: readonly CompiledGrader[];
  read: (file: string) => Promise<string>;
  /** Grades a submission; never throws (see `runJob`). */
  grade: (file: string, source: string) => Promise<JobResult>;
  /** Called with each result as it is ready. */
  onResult?: (result: JobResult) => void;
  /**
   * Stops the batch: it resolves at once, with the results ready by then.
   * Submissions being graded are left out, and so are the ones after them.
   */
  signal?: AbortSignal;
}

interface BatchHost {
  pool: Pick<ProcessPool, "failed" | "close">;
  /** Aborted with the exit code for SIGINT or SIGTERM. */
  stop: AbortSignal;
  write: (json: string) => void | Promise<void>;
  log: (message: string) => void;
}

/**
 * The first cancellation freezes the report. A signal received by the
 * time the report is written takes precedence for the exit code.
 */
export async function gradeAndReport(
  batch: Omit<Batch, "signal">,
  { pool, stop, write, log }: BatchHost,
): Promise<number> {
  let results: JobResult[];
  try {
    results = await gradeBatch({ ...batch, signal: AbortSignal.any([stop, pool.failed]) });
  } finally {
    await pool.close();
  }

  await write(`${jsonForTerminal(results)}\n`);
  const left = `${String(batch.files.length - results.length)} of ${String(batch.files.length)}`;
  if (stop.aborted) {
    log(`stopped: ${left} submissions were not graded and are left out of the results`);
    return stop.reason as number;
  }
  if (pool.failed.aborted) {
    const { message } = pool.failed.reason as Error;
    log(`stopped, as ${message}: ${left} submissions were not graded and are left out`);
    return 1;
  }
  return results.some(needsReview) ? 1 : 0;
}

export async function gradeBatch(batch: Batch): Promise<JobResult[]> {
  const { files, signal } = batch;
  if (signal?.aborted) return [];
  const results = new Array<JobResult | undefined>(files.length);
  const stopped = () => signal?.aborted ?? false;
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < files.length && !stopped(); i = next++) {
      const file = files[i] ?? "";
      const input = await batch
        .read(file)
        .catch((error: unknown) => unreadable(file, error, batch.graders));
      if (stopped()) return;
      const result = typeof input === "string" ? await batch.grade(file, input) : input;
      // Graded while stopping, e.g. with its host processes killed.
      if (stopped()) return;
      results[i] = result;
      batch.onResult?.(result);
    }
  };
  const aborted = Promise.withResolvers<undefined>();
  const stop = () => {
    aborted.resolve(undefined);
  };
  signal?.addEventListener("abort", stop);
  try {
    const workers = Array.from({ length: Math.min(batch.concurrency, files.length) }, worker);
    await Promise.race([Promise.all(workers), aborted.promise]);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  return results.filter((result) => result !== undefined);
}

function unreadable(file: string, error: unknown, graders: readonly CompiledGrader[]): JobResult {
  const reason = error instanceof Error ? error.message : String(error);
  const status = "input_error";
  const message = `The submission couldn't be read: ${reason}`;
  const summary = summarize(graders, {
    status,
    error: message,
    plans: plansOf(graders),
    tests: [],
  });
  return {
    submission: file,
    status,
    error: message,
    compile: { ok: false, diagnostics: [] },
    tests: [],
    score: 0,
    maxScore: sumScores(summary.graders.map((g) => g.maxScore)),
    ...summary,
    durationMs: 0,
  };
}
