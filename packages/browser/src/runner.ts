/**
 * The page's side of the runner: a sandbox frame, whose workers hold the
 * coordinator (see `coordinator.ts`) and the VMs, and what the page asks of
 * them. All of the frame runs in one process, so a VM may take it down, and
 * nothing it says is trusted: replies are checked, and a frame that stops
 * answering is replaced.
 */
import {
  type CompiledGraderData,
  type JobSpec,
  MAX_TEXT,
  messagePortChannel,
  RpcPeer,
  systemClock,
  truncate,
} from "@dp-wasm/core";
import { type Isolation, JobResult } from "@dp-wasm/model";

import { ENTRIES, type SandboxAssets } from "./files.ts";
import type { GradingPackage } from "./grading-package.ts";
import { watch } from "./heartbeat.ts";
import { LanguageClient } from "./language-client.ts";
import { GRADE } from "./protocol.ts";
import { type SandboxFiles, sandboxUrl, startSandboxFrame } from "./sandbox.ts";

export interface BrowserRunnerOptions {
  /** The files the sandbox is given, from `loadSandboxAssets`. */
  sandbox: SandboxAssets;
  /** Where the hidden frame goes; `document.body` by default. */
  container?: HTMLElement;
}

export interface GradeOptions {
  /** How to keep the tests apart; as the assignment says by default. */
  isolation?: Isolation;
}

/**
 * Time a job may take beyond its deadlines, which the coordinator keeps, for
 * both of its attempts (see `runJob`), before the frame is replaced.
 */
const JOB_SLACK_MS = 30_000;
/** Largest reply: a job's result, with its tests' output. */
const MAX_REPLY_BYTES = 64 * 1024 * 1024;

/**
 * Grades jobs, one at a time, and answers the editor (see `openEditor`), in
 * a sandbox frame, started when it is first needed, whose origin is opaque
 * and which may make no request (see `sandbox.ts`). The VMs need
 * `SharedArrayBuffer`, so the page must be cross-origin isolated (COOP
 * `same-origin`, COEP `require-corp`); the frame is allowed to be too. It
 * inherits the page's CSP, which must allow what its own does (see
 * `sandboxDocument`).
 *
 * Results come from code the student controls: show them, but don't trust
 * them. Their shape is checked.
 */
export class BrowserRunner {
  readonly #options: BrowserRunnerOptions;
  /** Rejects once this is closed. */
  readonly #closed = Promise.withResolvers<never>();
  #isClosed = false;
  #frame: RunnerFrame | undefined;
  /** One each: it counts the epochs of the VM's checks. */
  readonly #languages = new Map<string, LanguageClient>();
  /** Settles once the jobs sent so far have: they are graded one at a time. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: BrowserRunnerOptions) {
    this.#options = options;
    // Nothing may be waiting for it.
    this.#closed.promise.catch(() => undefined);
  }

  /**
   * Grades `source`, a submission identified as `submission` in the result,
   * with the graders of `assignment` (from `loadGradingPackage`), once the
   * jobs sent before are done. `process` isolation runs as `vm`, and the
   * result says so. If the frame is lost, grades again in another; rejects
   * if that is lost too, the package doesn't fit the sandbox files, or this
   * is closed before the job ends.
   */
  grade(
    assignment: GradingPackage,
    submission: string,
    source: string,
    options: GradeOptions = {},
  ): Promise<JobResult> {
    const { runtime } = assignment;
    const fingerprint = this.#options.sandbox.runtimes.get(runtime.id);
    if (fingerprint !== runtime.fingerprint) {
      const problem =
        fingerprint === undefined
          ? `the runner has no ${runtime.id} runtime`
          : `its graders were compiled by another version of ${runtime.id} than the runner's`;
      return Promise.reject(new Error(`can't grade with this grading package: ${problem}`));
    }
    const job: JobSpec<CompiledGraderData> = {
      submission,
      source,
      fileName: assignment.submission.fileName,
      maxBytes: assignment.submission.maxBytes,
      runtime: runtime.id,
      limits: assignment.limits,
      isolation: options.isolation ?? assignment.isolation,
      graders: [...assignment.graders],
    };
    const result = this.#queue.then(() => this.#grade(job));
    this.#queue = result.catch(() => undefined);
    return Promise.race([result, this.#closed.promise]);
  }

  /** The language VM of `runtime`, for the editor; it starts when it is first asked. */
  language(runtime: string): LanguageClient {
    let client = this.#languages.get(runtime);
    if (client === undefined) {
      client = new LanguageClient(runtime, async (method, params) =>
        this.#running().request(method, params),
      );
      this.#languages.set(runtime, client);
    }
    return client;
  }

  /** Removes the frame, which stops everything running in it; jobs not done yet reject. */
  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#closed.reject(new Error("the runner is closed"));
    this.#frame?.remove("it was closed");
  }

  async #grade(job: JobSpec<CompiledGraderData>): Promise<JobResult> {
    const timeoutMs = 2 * job.limits.jobTimeoutMs + JOB_SLACK_MS;
    let lost: string | undefined;
    for (;;) {
      const frame = this.#running();
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const result = JobResult.parse(await frame.request(GRADE, job, signal));
        return lost === undefined ? result : { ...result, retried: result.retried ?? lost };
      } catch (error) {
        if (signal.aborted) {
          const reason = `it didn't grade a job within ${String(timeoutMs)} ms`;
          frame.lose(reason);
          throw new Error(`lost the sandbox: ${reason}`, { cause: error });
        }
        if (frame.lost === undefined) throw error;
        if (lost !== undefined)
          throw new Error(`lost the sandbox twice, the second time: ${frame.lost}`, {
            cause: error,
          });
        lost = `the sandbox (${frame.lost})`;
      }
    }
  }

  /** The frame, or another if it was lost. */
  #running(): RunnerFrame {
    if (this.#isClosed) throw new Error("the runner is closed");
    if (this.#frame === undefined || this.#frame.lost !== undefined) {
      const { sandbox, container = document.body } = this.#options;
      this.#frame = new RunnerFrame(sandbox.files, container);
    }
    return this.#frame;
  }
}

/** The sandbox frame, until it is lost. Requests wait in the port until the coordinator has loaded. */
class RunnerFrame {
  readonly #remove: () => void;
  readonly #peer: RpcPeer;
  readonly #unwatch: () => void;
  /** Why it is gone, once it is. */
  #lost: string | undefined;

  constructor(files: SandboxFiles, container: HTMLElement) {
    const lose = (reason: string) => {
      this.lose(reason);
    };
    const { port1, port2 } = new MessageChannel();
    const channel = messagePortChannel(port1, {
      maxMessageBytes: MAX_REPLY_BYTES,
      onInvalid: lose,
    });
    // It has nothing to ask the page.
    this.#peer = new RpcPeer(channel, { maxIncomingRequests: 0, onViolation: lose });
    this.#unwatch = watch(this.#peer, systemClock, lose);
    this.#remove = startSandboxFrame(files, sandboxUrl(ENTRIES.coordinator), port2, container, {
      onFailed: (detail) => {
        lose(`it failed: ${truncate(detail, MAX_TEXT)}`);
      },
    });
  }

  get lost(): string | undefined {
    return this.#lost;
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.#peer.request(method, params, signal);
  }

  lose(reason: string): void {
    if (this.#lost !== undefined) return;
    console.warn(`removed the sandbox: ${reason}`);
    this.remove(reason);
  }

  /** Removes the frame, which stops its workers. */
  remove(reason: string): void {
    if (this.#lost !== undefined) return;
    this.#lost = reason;
    this.#unwatch();
    this.#peer.close();
    this.#remove();
  }
}
