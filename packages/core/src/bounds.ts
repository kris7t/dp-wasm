import type { Limits } from "@dp-wasm/protocol";

/** Compiler diagnostics kept per compilation. */
export const MAX_DIAGNOSTICS = 50;
/** Characters kept of a diagnostic, a feedback text or an error message. */
export const MAX_TEXT = 10_000;
/** Output kept of a grader VM (its log). */
export const MAX_LOG = 64 * 1024;

/** JSON escapes a character in at most 6 bytes (`\u00XX`). */
const JSON_BYTES_PER_CHAR = 6;
/** Room for everything else in a message: ids, field names, numbers. */
const MESSAGE_OVERHEAD = 64 * 1024;

/**
 * The largest message a host process sends when it keeps to `limits` (in
 * JSON, with bytes as base64): one payload or artifact, a VM's output, the
 * kept diagnostics, and one text such as feedback. A coordinator can refuse
 * anything larger before reading it.
 */
export function maxMessageBytes(limits: Pick<Limits, "payloadBytes" | "outputBytes">): number {
  const base64 = Math.ceil(limits.payloadBytes / 3) * 4;
  const texts = Math.max(limits.outputBytes, MAX_LOG) + MAX_DIAGNOSTICS * MAX_TEXT + MAX_TEXT;
  return base64 + JSON_BYTES_PER_CHAR * texts + MESSAGE_OVERHEAD;
}
