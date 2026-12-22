/**
 * The page's side of the editor's language VM: a host frame of its own,
 * started when the editor first asks for something. Like a student VM's, it
 * is untrusted: replies are checked, and it has nothing to request.
 */
import {
  Completions,
  Diagnostics,
  FormattedSource,
  Hover,
  type LanguageDiagnostic,
  type LanguageRequest,
  SignatureHelp,
  systemClock,
} from "@dp-wasm/core";
import * as z from "zod";

import { HostFrame } from "./host-frames.ts";
import { LANGUAGE_REQUEST, LANGUAGE_START } from "./protocol.ts";
import type { SandboxFiles } from "./sandbox.ts";

const LanguageOutcome = z.union([
  z.strictObject({
    ok: z.literal(true),
    value: z.union([
      z.strictObject({ ok: z.literal(true), value: z.unknown() }),
      z.strictObject({ ok: z.literal(false), error: z.string() }),
    ]),
  }),
  z.object({ ok: z.literal(false), failure: z.object({ detail: z.string().optional() }) }),
]);

const START_TIMEOUT_MS = 60_000;
/** The VM is stopped if a request takes longer: it may be stuck. */
const TIMEOUT_MS = 5_000;
/** Compiling runs the student's code; the VM ends that itself a little before. */
const CHECK_TIMEOUT_MS = 8_000;
/** Largest reply: completions with their documentation. */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

export interface LanguageHostOptions {
  runtime: string;
  files: SandboxFiles;
  /** The bootstrap URL pattern of its frame; a `srcdoc` without. */
  bootstrap?: string | undefined;
}

export class LanguageHost {
  readonly #options: LanguageHostOptions;
  #running: { frame: HostFrame; started: Promise<unknown> } | undefined;
  /** Closed, or the sandbox has no language VM for the runtime: nothing to try again. */
  #unavailable = false;

  constructor(options: LanguageHostOptions) {
    this.#options = options;
  }

  complete = (source: string, line: number, column: number) =>
    this.#request({ op: "complete", source, line, column }, Completions);
  hover = (source: string, line: number, column: number) =>
    this.#request({ op: "hover", source, line, column }, Hover);
  signature = (source: string, line: number, column: number) =>
    this.#request({ op: "signature", source, line, column }, SignatureHelp);
  format = (source: string) => this.#request({ op: "format", source }, FormattedSource);
  /** Compiles the code. If that takes the VM down, it says so instead. */
  check = async (source: string, fileName: string): Promise<LanguageDiagnostic[]> => {
    const request = { op: "check", source, fileName } as const;
    const found = await this.#request(request, Diagnostics, CHECK_TIMEOUT_MS);
    if (found !== undefined) return found;
    if (this.#unavailable) return [];
    const message = "Compiling this code failed: it may take too much time or memory.";
    return [{ severity: "error", message, from: { line: 1, column: 0 }, to: null }];
  };

  /**
   * Asks the VM, starting it first unless it runs; `undefined` if it can't
   * answer. One that takes too long, or stopped, is replaced for the next
   * request.
   */
  async #request<T>(
    request: LanguageRequest,
    reply: z.ZodType<T>,
    timeoutMs = TIMEOUT_MS,
  ): Promise<T | undefined> {
    if (this.#unavailable) return undefined;
    const { frame, started } = (this.#running ??= this.#start());
    try {
      await started;
    } catch (error) {
      console.warn("no language intelligence:", error);
      // Unless the frame was lost, the runtime has no language VM to start.
      if (this.#runs(frame)) this.#unavailable = true;
      frame.kill();
      return undefined;
    }
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const outcome = LanguageOutcome.parse(
        await frame.request(LANGUAGE_REQUEST, { request, timeoutMs }, signal),
      );
      if (!outcome.ok) frame.kill(outcome.failure.detail ?? "the VM failed");
      else if (outcome.value.ok) return reply.parse(outcome.value.value);
      // Only the request failed, as formatting code that doesn't parse does.
      else console.debug(`language VM: ${request.op} failed:`, outcome.value.error);
    } catch (error) {
      frame.kill(`a request failed: ${String(error)}`);
    }
    return undefined;
  }

  /** Whether `frame` is still the VM's: one that was lost isn't. */
  #runs(frame: HostFrame): boolean {
    return this.#running?.frame === frame;
  }

  /** Stops the VM for good. */
  close(): void {
    this.#unavailable = true;
    this.#running?.frame.kill();
  }

  #start(): { frame: HostFrame; started: Promise<unknown> } {
    const { runtime, files, bootstrap } = this.#options;
    // A student's: it may send no requests, only the replies it owes.
    const frame = new HostFrame("student", "vm", {
      files,
      bootstrap: { student: bootstrap },
      container: document.body,
      maxMessageBytes: { student: MAX_REPLY_BYTES, grader: MAX_REPLY_BYTES },
      startTimeoutMs: 30_000,
      log: (message) => {
        console.warn(`language VM: ${message}`);
      },
      clock: systemClock,
    });
    const running = {
      frame,
      started: frame.request(LANGUAGE_START, runtime, AbortSignal.timeout(START_TIMEOUT_MS)),
    };
    void frame.torndown.then(() => {
      if (this.#running === running) this.#running = undefined;
    });
    return running;
  }
}
