/**
 * What the editor asks a runtime's language VM, and its replies. Like
 * student VMs, language VMs run the student's code (compiling runs macros,
 * for one), so the editor checks each reply with these schemas, which cut
 * texts to size, and shows the texts as nothing but text.
 */
import { DiagnosticCode, Severity, SourcePosition } from "@dp-wasm/model";
import * as z from "zod";

import { MAX_DIAGNOSTICS, MAX_TEXT } from "./bounds.ts";
import { truncate } from "./deadline.ts";
import type { Outcome } from "./vm.ts";

/** Completions kept of a reply. */
const MAX_COMPLETIONS = 200;
/** Signatures, documentation entries, parameters and the like kept of each. */
const MAX_ITEMS = 50;
const MAX_NAME = 500;

const text = (max: number) => z.string().transform((value) => truncate(value, max));
const list = <T extends z.ZodType>(item: T, max: number) =>
  z
    .array(z.unknown())
    .transform((items) => items.slice(0, max))
    .pipe(z.array(item));

const at = { source: z.string(), line: z.int().positive(), column: z.int().nonnegative() };

/** Each carries the whole source: the VM keeps nothing between requests. */
export const LanguageRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("complete"), ...at }),
  z.strictObject({ op: z.literal("hover"), ...at }),
  z.strictObject({ op: z.literal("signature"), ...at }),
  z.strictObject({ op: z.literal("format"), source: z.string() }),
  z.strictObject({
    op: z.literal("check"),
    source: z.string(),
    fileName: z.string(),
    /** Higher for each check: it replaces those before (see `LanguageVm`). */
    epoch: z.int().positive(),
    /** Not to be cancelled (see `LanguageVm.keepCheck`). */
    keep: z.boolean().optional(),
  }),
]);
export type LanguageRequest = z.infer<typeof LanguageRequest>;

/** The reply to `complete`. */
export const Completions = list(
  z.strictObject({
    label: z.string().min(1).max(MAX_NAME),
    kind: z.enum(["function", "macro", "module", "attribute", "variable", "field", "keyword"]),
    detail: text(MAX_NAME),
    doc: text(MAX_TEXT),
  }),
  MAX_COMPLETIONS,
);
export type Completions = z.infer<typeof Completions>;

/** The reply to `hover`: `null` where there is nothing to tell. */
export const Hover = z
  .strictObject({
    from: SourcePosition,
    to: SourcePosition,
    items: list(
      z.strictObject({
        title: text(MAX_NAME),
        kind: text(MAX_NAME),
        specs: list(text(MAX_TEXT), MAX_ITEMS),
        doc: text(MAX_TEXT),
      }),
      MAX_ITEMS,
    ),
  })
  .nullable();
export type Hover = z.infer<typeof Hover>;

/** The reply to `signature`: `null` outside a call. */
export const SignatureHelp = z
  .strictObject({
    /** The parameter the position is in, from 0. */
    active: z.int().nonnegative(),
    signatures: list(
      z.strictObject({
        name: text(MAX_NAME),
        params: list(text(MAX_NAME), MAX_ITEMS),
        doc: text(MAX_TEXT),
      }),
      MAX_ITEMS,
    ),
  })
  .nullable();
export type SignatureHelp = z.infer<typeof SignatureHelp>;

/** The reply to `format`: the whole source, formatted. */
export const FormattedSource = z.string();

const LanguageDiagnostic = z.strictObject({
  severity: Severity.catch("info"),
  message: text(MAX_TEXT),
  from: SourcePosition,
  to: SourcePosition.nullable(),
  code: DiagnosticCode.optional(),
});
export type LanguageDiagnostic = z.infer<typeof LanguageDiagnostic>;
/** The reply to `check`. */
export const Diagnostics = list(LanguageDiagnostic, MAX_DIAGNOSTICS);

export type LanguageReply = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * A VM that answers the editor's requests, several at once. But only the
 * check of the highest epoch matters: it cancels those of lower ones, also
 * those that come later. The reply of a cancelled check isn't `ok`.
 *
 * Only a runtime that can end a check early has the methods for that: with
 * others, all run to their end. See `Checks`.
 */
export interface LanguageVm {
  /**
   * Fails if the VM did, which then answers no more. The reply is as the VM
   * sent it, its value unchecked; one that isn't `ok` failed on its own.
   */
  request(request: LanguageRequest, timeoutMs: number): Promise<Outcome<LanguageReply>>;
  /** Has the check of `epoch` go on, whatever is cancelled, as its reply is needed. */
  keepCheck?(epoch: number): void;
  /** Cancels the checks up to `epoch`, but for those kept. */
  cancelChecks?(epoch: number): void;
}
