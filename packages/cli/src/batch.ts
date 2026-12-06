/**
 * Grading a batch of submissions, some at a time, into results in the order
 * of the submissions. A submission that can't be read gets an `input_error`
 * result and the others are still graded, so that the report is complete;
 * only stopping the batch leaves submissions out.
 */
import type { JobResult } from "@dp-wasm/protocol";

export interface Batch {
  /** The submissions, identified by their paths. */
  files: string[];
  /** Submissions graded at the same time. */
  concurrency: number;
  /** The points the selected graders make possible. */
  maxScore: number;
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

export async function gradeBatch(batch: Batch): Promise<JobResult[]> {
  const { files, signal } = batch;
  const results = new Array<JobResult | undefined>(files.length);
  const stopped = () => signal?.aborted ?? false;
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < files.length && !stopped(); i = next++) {
      const file = files[i] ?? "";
      const result = await batch.read(file).then(
        (source) => batch.grade(file, source),
        (error: unknown) => unreadable(file, error, batch.maxScore),
      );
      // Graded while stopping, e.g. with its host processes killed.
      if (stopped()) return;
      results[i] = result;
      batch.onResult?.(result);
    }
  };
  const aborted = new Promise<void>((resolve) => {
    if (signal?.aborted ?? false) resolve();
    signal?.addEventListener("abort", () => {
      resolve();
    });
  });
  const workers = Array.from({ length: Math.min(batch.concurrency, files.length) }, worker);
  await Promise.race([Promise.all(workers), aborted]);
  return results.filter((result) => result !== undefined);
}

function unreadable(file: string, error: unknown, maxScore: number): JobResult {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    submission: file,
    status: "input_error",
    error: `The submission couldn't be read: ${reason}`,
    compile: { ok: false, diagnostics: [] },
    tests: [],
    score: 0,
    maxScore,
    durationMs: 0,
  };
}
