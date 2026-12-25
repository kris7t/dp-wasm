/**
 * The coordinator's side of an editor's language VM: a host worker of its
 * own, started when the editor first asks for something. Like a student
 * VM's, it is untrusted: replies are checked, and it has nothing to request.
 */
import type { LanguageRequest } from "@dp-wasm/core";
import * as z from "zod";

import { HostWorker } from "./host-workers.ts";
import {
  type CheckAction,
  HOST_LANGUAGE,
  HOST_LANGUAGE_CHECKS,
  HOST_LANGUAGE_START,
  LanguageReplies,
} from "./protocol.ts";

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
/**
 * The VM is stopped if a request takes longer: it may be stuck. The first
 * completions load much of the VM's code, which takes seconds on a slow
 * computer; the VM answers other requests meanwhile.
 */
const TIMEOUT_MS = 15_000;
/** Checks only parse the source or read its clauses: nothing to load first. */
const CHECK_TIMEOUT_MS = 8_000;
/** Largest reply: completions with their documentation. */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

/** No reply: the VM stopped, not necessarily because of the request. */
const LOST = Symbol("lost");

export class LanguageHost {
  readonly #runtime: string;
  #running: { host: HostWorker; started: Promise<unknown> } | undefined;
  /** The sandbox has no language VM for the runtime: nothing to try again. */
  #unavailable = false;
  /** How often it was stopped on purpose. */
  #stops = 0;

  constructor(runtime: string) {
    this.#runtime = runtime;
  }

  /** The reply to `request`, or the one for its failure (see `LanguageReplies`). */
  async request(request: LanguageRequest): Promise<unknown> {
    const stops = this.#stops;
    let reply = await this.#ask(request);
    // Another VM may answer: this one is stopped if a request beside takes too
    // long. Not for checks, which are the likeliest to, and which the editor's
    // next one replaces anyway, nor if nobody needs the VM any more.
    if (reply === LOST && request.op !== "check" && stops === this.#stops)
      reply = await this.#ask(request);
    if (reply !== undefined && reply !== LOST) return reply;
    if (request.op === "check") return this.#unavailable ? [] : null;
    return request.op === "complete" ? [] : null;
  }

  /** Passes the action on, after the checks that wait for the VM to start. */
  checks(action: CheckAction): void {
    const { host, started } = this.#running ?? {};
    started?.then(() => host?.request(HOST_LANGUAGE_CHECKS, action)).catch(() => undefined);
  }

  /** Stops the VM; the next request starts another. */
  stop(): void {
    this.#stops++;
    const host = this.#running?.host;
    this.#running = undefined;
    host?.kill();
  }

  /**
   * Asks the VM, starting it first unless it runs; `undefined` if it can't
   * answer, or `LOST` if it stopped before it did. One that takes too long, or
   * stopped, is replaced for the next request.
   */
  async #ask(request: LanguageRequest): Promise<unknown> {
    if (this.#unavailable) return undefined;
    const { host, started } = (this.#running ??= this.#start());
    try {
      await started;
    } catch (error) {
      console.warn("no language intelligence:", error);
      // Unless the host was lost, the runtime has no language VM to start.
      if (this.#runs(host)) this.#unavailable = true;
      host.kill();
      return undefined;
    }
    const timeoutMs = request.op === "check" ? CHECK_TIMEOUT_MS : TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const outcome = LanguageOutcome.parse(
        await host.request(HOST_LANGUAGE, { request, timeoutMs }, signal),
      );
      if (!outcome.ok) {
        host.kill(outcome.failure.detail ?? "the VM failed");
        return LOST;
      }
      if (outcome.value.ok) return LanguageReplies[request.op].parse(outcome.value.value);
      // Only the request failed, as formatting code that doesn't parse does.
      console.debug(`language VM: ${request.op} failed:`, outcome.value.error);
    } catch (error) {
      host.kill(`a request failed: ${String(error)}`);
      // Taking too long is more likely the request's own doing.
      if (!signal.aborted) return LOST;
    }
    return undefined;
  }

  /** Whether `host` is still the VM's: one that was lost isn't. */
  #runs(host: HostWorker): boolean {
    return this.#running?.host === host;
  }

  #start(): { host: HostWorker; started: Promise<unknown> } {
    // A student's: it may send no requests, only the replies it owes.
    const host = new HostWorker("student", MAX_REPLY_BYTES);
    const signal = AbortSignal.timeout(START_TIMEOUT_MS);
    const running = { host, started: host.request(HOST_LANGUAGE_START, this.#runtime, signal) };
    void host.torndown.then(() => {
      if (this.#running === running) this.#running = undefined;
    });
    return running;
  }
}
