/**
 * The coordinator in the page: grades jobs with VMs in host frames (see
 * `host-frames.ts`). It runs none of the student's code.
 */
import { compiledGrader, type JobSpec, maxMessageBytes, runJob } from "@dp-wasm/core";
import type { Isolation, JobResult } from "@dp-wasm/model";

import { type BootstrapUrls, bootstrapUrls } from "./bootstrap.ts";
import type { SandboxAssets } from "./files.ts";
import type { GradingPackage } from "./grading-package.ts";
import { HostFrames } from "./host-frames.ts";

export interface BrowserGraderOptions {
  /** The files the sandboxes are given, from `loadSandboxAssets`. */
  sandbox: SandboxAssets;
  /**
   * Where the host frames of each role load the bootstrap document from (see
   * `bootstrap.ts`), so that they run in processes of their own: a pattern
   * for all, or one for each role. Frames without are `srcdoc`s.
   */
  bootstrap?: string | BootstrapUrls;
  /** Where the hidden host frames go; `document.body` by default. */
  container?: HTMLElement;
}

/**
 * Grades jobs, one at a time, in host frames whose origins are opaque and
 * which may make no request (see `sandbox.ts`). The VMs need
 * `SharedArrayBuffer`, so the page must be cross-origin isolated (COOP
 * `same-origin`, COEP `require-corp`); the frames are allowed to be too.
 * `srcdoc` frames inherit the page's CSP, which must allow what their own
 * does (see `sandboxDocument`).
 *
 * Results come from code the student controls: show them, but don't trust
 * them.
 */
export class BrowserGrader {
  readonly #options: BrowserGraderOptions;
  readonly #bootstrap: BootstrapUrls;
  /** Rejects once this is closed. */
  readonly #closed = Promise.withResolvers<never>();
  #isClosed = false;
  /** The host frames of the job being graded. */
  #frames: HostFrames | undefined;
  /** Settles once the jobs sent so far have: they are graded one at a time. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: BrowserGraderOptions) {
    this.#options = options;
    this.#bootstrap = bootstrapUrls(options.bootstrap);
    // Nothing may be waiting for it.
    this.#closed.promise.catch(() => undefined);
  }

  /**
   * Grades `source`, a submission identified as `submission` in the result,
   * with the graders of `assignment` (from `loadGradingPackage`), once the
   * jobs sent before are done. Rejects if the package doesn't fit the
   * sandbox files, or this is closed before the job ends.
   */
  grade(
    assignment: GradingPackage,
    submission: string,
    source: string,
    options: { isolation?: Isolation } = {},
  ): Promise<JobResult> {
    const { runtime, limits } = assignment;
    const fingerprint = this.#options.sandbox.runtimes.get(runtime.id);
    if (fingerprint !== runtime.fingerprint) {
      const problem =
        fingerprint === undefined
          ? `the runner has no ${runtime.id} runtime`
          : `its graders were compiled by another version of ${runtime.id} than the runner's`;
      return Promise.reject(new Error(`can't grade with this grading package: ${problem}`));
    }
    const result = this.#queue.then(() =>
      this.#grade({
        submission,
        source,
        fileName: assignment.submission.fileName,
        maxBytes: assignment.submission.maxBytes,
        runtime: runtime.id,
        limits,
        isolation: options.isolation ?? assignment.isolation,
        graders: assignment.graders.map((grader) =>
          compiledGrader(grader, limits.graderArtifactBytes),
        ),
      }),
    );
    this.#queue = result.catch(() => undefined);
    return Promise.race([result, this.#closed.promise]);
  }

  async #grade(job: JobSpec): Promise<JobResult> {
    if (this.#isClosed) return this.#closed.promise;
    const { sandbox, container } = this.#options;
    // Host frames for the job, which may send what its limits allow.
    const frames = new HostFrames({
      files: sandbox.files,
      bootstrap: this.#bootstrap,
      ...(container && { container }),
      maxMessageBytes: maxMessageBytes(job.limits),
      log: (message) => {
        console.warn(message);
      },
    });
    this.#frames = frames;
    try {
      return await runJob(frames, job);
    } finally {
      this.#frames = undefined;
      await frames.close();
    }
  }

  /** Removes the host frames, which stops everything running in them; jobs not done yet reject. */
  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#closed.reject(new Error("the grader is closed"));
    void this.#frames?.close();
  }
}
