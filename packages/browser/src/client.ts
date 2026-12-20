/**
 * The page's side: starts the runner's frame and sends it jobs.
 */
import type { GraderSource, JobSpec } from "@dp-wasm/core";
import { messagePortChannel, RpcPeer } from "@dp-wasm/core";
import { JobResult } from "@dp-wasm/model";

import { ENTRIES } from "./files.ts";
import { CONNECT, FrameReady, GRADE, SandboxFailed } from "./protocol.ts";
import { type SandboxFiles, sandboxUrl, startSandboxFrame } from "./sandbox.ts";

export interface BrowserGraderOptions {
  /** The files the sandboxes are given, from `loadSandboxFiles`. */
  files: SandboxFiles;
  /** Where the (hidden) frame goes; `document.body` by default. */
  container?: HTMLElement;
  /** How long the frame may take to start; 30 s by default. */
  readyTimeoutMs?: number;
  /**
   * Time a job may take beyond its own deadlines before the frame is
   * removed, with everything running in it; 10 s by default.
   */
  slackMs?: number;
}

/**
 * Grades jobs in a sandbox frame of its own (see `sandbox.ts`), whose origin,
 * and that of the VMs' frames and workers, is opaque, and which may make no
 * request. Its VMs need `SharedArrayBuffer`, so the page must be cross-origin
 * isolated (COOP `same-origin`, COEP `require-corp`); the frame is allowed
 * to be too. The frames inherit the page's CSP too, which must allow what
 * theirs does (see `sandboxDocument`).
 *
 * Results come from code the student controls: show them, but don't trust
 * them. Their shape is checked.
 */
export class BrowserGrader {
  readonly #frame: HTMLIFrameElement;
  readonly #peer: RpcPeer;
  readonly #slackMs: number;
  /** Settles once the jobs sent so far have: the frame grades one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  private constructor(frame: HTMLIFrameElement, peer: RpcPeer, slackMs: number) {
    this.#frame = frame;
    this.#peer = peer;
    this.#slackMs = slackMs;
  }

  static async open(options: BrowserGraderOptions): Promise<BrowserGrader> {
    let frame: HTMLIFrameElement | undefined;
    const { promise: ready, resolve, reject } = Promise.withResolvers<undefined>();
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame?.contentWindow) return;
      if (FrameReady.safeParse(event.data).success) resolve(undefined);
      const failed = SandboxFailed.safeParse(event.data);
      if (failed.success) reject(new Error(`the grader's frame failed: ${failed.data.detail}`));
    };
    addEventListener("message", onMessage);
    const timer = setTimeout(() => {
      reject(new Error("the grader's frame didn't start"));
    }, options.readyTimeoutMs ?? 30_000);
    try {
      // Appended before anything in it runs.
      frame = await startSandboxFrame(
        options.files,
        sandboxUrl(ENTRIES.coordinator),
        options.container ?? document.body,
      );
      await ready;
    } catch (error) {
      frame?.remove();
      throw error;
    } finally {
      clearTimeout(timer);
      removeEventListener("message", onMessage);
    }

    const { port1, port2 } = new MessageChannel();
    // `*`: the frame's origin is opaque; this is the window that just said
    // it was ready.
    frame.contentWindow?.postMessage({ type: CONNECT }, "*", [port2]);
    const peer = new RpcPeer(messagePortChannel(port1), { maxIncomingRequests: 0 });
    return new BrowserGrader(frame, peer, options.slackMs ?? 10_000);
  }

  /**
   * Grades a job, compiling its graders in the frame, once the jobs sent
   * before are done. If the frame doesn't answer in time (the job's
   * deadline, its graders' compile deadlines and the slack), it is removed,
   * and this and the jobs still waiting reject.
   */
  grade(job: JobSpec<GraderSource>): Promise<JobResult> {
    const result = this.#queue.then(() => this.#grade(job));
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #grade(job: JobSpec<GraderSource>): Promise<JobResult> {
    if (this.#closed) throw new Error("the grader is closed");
    const { limits } = job;
    const timeoutMs =
      limits.jobTimeoutMs + job.graders.length * limits.graderCompileTimeoutMs + this.#slackMs;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return JobResult.parse(await this.#peer.request(GRADE, job, signal));
    } catch (error) {
      if (signal.aborted) {
        this.close();
        throw new Error(`the grader's frame didn't answer within ${String(timeoutMs)} ms`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  /** Removes the frame, which stops everything running in it. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#peer.close();
    this.#frame.remove();
  }
}
