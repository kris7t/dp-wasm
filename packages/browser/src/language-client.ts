/** The editor's side of a language VM, which the coordinator runs (see `language-host.ts`). */
import type {
  Completions,
  Hover,
  LanguageDiagnostic,
  LanguageRequest,
  SignatureHelp,
} from "@dp-wasm/core";

import {
  type CheckAction,
  LANGUAGE,
  LANGUAGE_CHECKS,
  LANGUAGE_STOP,
  LanguageReplies,
} from "./protocol.ts";

type Ask = (method: string, params: unknown) => Promise<unknown>;

/**
 * Asks the language VM of one runtime. No request fails: one that can't be
 * answered has the reply that tells nothing (see `LanguageReplies`). The
 * coordinator checked the replies, but it shares a process with VMs: they
 * are checked again.
 */
export class LanguageClient {
  readonly #runtime: string;
  readonly #ask: Ask;
  /** The last check's. */
  #epoch = 0;

  constructor(runtime: string, ask: Ask) {
    this.#runtime = runtime;
    this.#ask = ask;
  }

  complete(source: string, line: number, column: number): Promise<Completions> {
    const reply = this.#request({ op: "complete", source, line, column });
    return reply.then((value) => LanguageReplies.complete.parse(value)).catch(() => []);
  }

  hover(source: string, line: number, column: number): Promise<Hover> {
    const reply = this.#request({ op: "hover", source, line, column });
    return reply.then((value) => LanguageReplies.hover.parse(value)).catch(() => null);
  }

  signature(source: string, line: number, column: number): Promise<SignatureHelp> {
    const reply = this.#request({ op: "signature", source, line, column });
    return reply.then((value) => LanguageReplies.signature.parse(value)).catch(() => null);
  }

  /** The source formatted; `null` if it can't be, e.g. because it doesn't parse. */
  format(source: string): Promise<string | null> {
    const reply = this.#request({ op: "format", source });
    return reply.then((value) => LanguageReplies.format.parse(value)).catch(() => null);
  }

  /**
   * Finds what is wrong with the code, in place of the checks before; `null`
   * if that takes the VM down, or was cancelled. With `keep`, it can't be.
   */
  check(
    source: string,
    fileName: string,
    { keep = false } = {},
  ): Promise<readonly LanguageDiagnostic[] | null> {
    const epoch = ++this.#epoch;
    const reply = this.#request({ op: "check", source, fileName, epoch, keep });
    return reply.then((value) => LanguageReplies.check.parse(value)).catch(() => null);
  }

  /** Has the last check go on, whatever is cancelled later. */
  keepCheck(): void {
    this.#checks("keepCheck");
  }

  /** Cancels the checks asked for so far, but for those kept, if the VM can. */
  cancelChecks(): void {
    this.#checks("cancelChecks");
  }

  /** Stops the VM, until it is asked again. */
  stop(): void {
    this.#ask(LANGUAGE_STOP, { runtime: this.#runtime }).catch(() => undefined);
  }

  #checks(action: CheckAction["action"]): void {
    const params = { runtime: this.#runtime, action, epoch: this.#epoch };
    this.#ask(LANGUAGE_CHECKS, params).catch(() => undefined);
  }

  #request(request: LanguageRequest): Promise<unknown> {
    return this.#ask(LANGUAGE, { runtime: this.#runtime, request });
  }
}
