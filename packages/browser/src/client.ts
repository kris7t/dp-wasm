/**
 * The page's side: starts the runner's frame and sends it jobs.
 */
import { type CompiledGraderData, type JobSpec, messagePortChannel, RpcPeer } from "@dp-wasm/core";
import { type Isolation, JobResult } from "@dp-wasm/model";

import { bootstrapSource, BootstrapUrls, bootstrapUrl } from "./bootstrap.ts";
import { ENTRIES, type SandboxAssets } from "./files.ts";
import type { GradingPackage } from "./grading-package.ts";
import {
  CONNECT,
  EDITOR_CHANGED,
  EDITOR_SOURCE,
  EditorSource,
  FrameReady,
  GRADE,
  OPEN_EDITOR,
  SandboxFailed,
} from "./protocol.ts";
import { sandboxUrl, startSandboxFrame } from "./sandbox.ts";

export interface BrowserGraderOptions {
  /** The files the sandboxes are given, from `loadSandboxAssets`. */
  sandbox: SandboxAssets;
  /**
   * Where the frames load the bootstrap document from (see `bootstrap.ts`),
   * so that they run in processes of their own: the workbench's frame, the
   * host frames of each role, and the language VM's. Frames without are `srcdoc`s.
   */
  bootstrap?: BootstrapUrls;
  /** Where the frame goes, hidden until the editor opens; `document.body` by default. */
  container?: HTMLElement;
  /** How long the frame may take to start; 30 s by default. */
  readyTimeoutMs?: number;
  /**
   * Time a job may take beyond its own deadlines before the frame is
   * removed, with everything running in it; 10 s by default.
   */
  slackMs?: number;
}

export interface EditorOptions {
  /** The runtime whose language to edit. */
  runtime: string;
  source: string;
  /**
   * Called with the text shortly after each change. The editor's frame can't
   * store anything: keep the text here, to open another editor with if the
   * frame is lost.
   */
  onChange?: (source: string) => void;
}

/** The editor in the workbench's frame. */
export interface BrowserEditor {
  /** The text as it is now. */
  source(): Promise<string>;
}

/**
 * Grades jobs in a sandbox frame of its own (see `sandbox.ts`), whose origin,
 * and that of the VMs' frames and workers, is opaque, and which may make no
 * request. Its VMs need `SharedArrayBuffer`, so the page must be cross-origin
 * isolated (COOP `same-origin`, COEP `require-corp`); the frame is allowed
 * to be too. A `srcdoc` frame inherits the page's CSP, which must allow
 * what its own does (see `sandboxDocument`), and the frames it loads.
 *
 * Results come from code the student controls: show them, but don't trust
 * them. Their shape is checked.
 */
export class BrowserGrader {
  readonly #frame: HTMLIFrameElement;
  readonly #peer: RpcPeer;
  readonly #runtimes: ReadonlyMap<string, string>;
  readonly #slackMs: number;
  /** Settles once the jobs sent so far have: the frame grades one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  private constructor(
    frame: HTMLIFrameElement,
    peer: RpcPeer,
    runtimes: ReadonlyMap<string, string>,
    slackMs: number,
  ) {
    this.#frame = frame;
    this.#peer = peer;
    this.#runtimes = runtimes;
    this.#slackMs = slackMs;
  }

  static async open(options: BrowserGraderOptions): Promise<BrowserGrader> {
    const { workbench, ...hosts } = BootstrapUrls.parse(options.bootstrap ?? {});
    const frameSrc = [
      ...new Set(
        Object.values(hosts)
          .filter((pattern) => pattern !== undefined)
          .map(bootstrapSource),
      ),
    ];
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
        options.sandbox.files,
        sandboxUrl(ENTRIES.workbench),
        options.container ?? document.body,
        {
          ...(workbench !== undefined && { url: bootstrapUrl(workbench) }),
          frameSrc,
          onFailed: (detail) => {
            reject(new Error(`the grader's frame failed: ${detail}`));
          },
        },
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
    frame.contentWindow?.postMessage({ type: CONNECT, bootstrap: hosts }, "*", [port2]);
    const peer = new RpcPeer(messagePortChannel(port1), { maxIncomingRequests: 0 });
    return new BrowserGrader(frame, peer, options.sandbox.runtimes, options.slackMs ?? 10_000);
  }

  /**
   * Grades `source`, a submission identified as `submission` in the result,
   * with the graders of `assignment` (from `loadGradingPackage`), once the
   * jobs sent before are done. If the frame doesn't answer in time (the
   * job's deadline and the slack), it is removed, and this and the jobs
   * still waiting reject.
   */
  grade(
    assignment: GradingPackage,
    submission: string,
    source: string,
    options: { isolation?: Isolation } = {},
  ): Promise<JobResult> {
    const { runtime } = assignment;
    const fingerprint = this.#runtimes.get(runtime.id);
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
    return result;
  }

  async #grade(job: JobSpec<CompiledGraderData>): Promise<JobResult> {
    if (this.#closed) throw new Error("the grader is closed");
    const timeoutMs = job.limits.jobTimeoutMs + this.#slackMs;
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

  /**
   * Shows the workbench's frame, which fills its container's width, with an
   * editor. Its text is the student's: check it as any submission. It
   * completes and checks code if the sandbox files hold the runtime's
   * language intelligence (see `loadSandboxAssets`).
   */
  async openEditor(options: EditorOptions): Promise<BrowserEditor> {
    const { runtime, source, onChange } = options;
    this.#peer.onEvent(EDITOR_CHANGED, (params) => {
      const changed = EditorSource.safeParse(params);
      if (changed.success) onChange?.(changed.data);
    });
    await this.#peer.request(OPEN_EDITOR, { runtime, source });
    this.#frame.hidden = false;
    return {
      source: async () => EditorSource.parse(await this.#peer.request(EDITOR_SOURCE, null)),
    };
  }

  /** Removes the frame, which stops everything running in it. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#peer.close();
    this.#frame.remove();
  }
}
