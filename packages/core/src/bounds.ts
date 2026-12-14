import type { Limits } from "@dp-wasm/model";

import type { VmRole } from "./vm.ts";

/** Compiler diagnostics kept per compilation. */
export const MAX_DIAGNOSTICS = 50;
/** Characters kept of a diagnostic, a feedback text or an error message. */
export const MAX_TEXT = 10_000;
/** Output kept of a grader VM (its log). */
export const MAX_LOG = 64 * 1024;

/** JSON escapes a character in at most 6 bytes (`\u00XX`). */
const JSON_BYTES_PER_CHAR = 6;
/**
 * Both stream labels have the same length. Count the separator between
 * chunks as well as the tuple and quotes around the text.
 */
const OUTPUT_CHUNK_OVERHEAD = '["stdout",""],'.length;
/** Room for everything else in a message: ids, field names, numbers. */
const MESSAGE_OVERHEAD = 64 * 1024;

/**
 * The largest message a host process of each role sends when it keeps to
 * `limits` (in JSON, with bytes as base64). Output travels in an exit
 * report or recycle reply, separately from artifacts and call payloads.
 * A coordinator can refuse anything larger before reading it.
 */
export function maxMessageBytes(
  limits: Pick<Limits, "payloadBytes" | "graderArtifactBytes" | "outputBytes">,
): Record<VmRole, number> {
  // Keep the existing allowance for diagnostics and other message text.
  const texts = Math.max(limits.outputBytes, MAX_LOG) + MAX_DIAGNOSTICS * MAX_TEXT + MAX_TEXT;
  const bound = (bytes: number, outputBytes: number) => {
    const payload = Math.ceil(bytes / 3) * 4 + JSON_BYTES_PER_CHAR * texts;
    // At worst each byte is a separate chunk containing one escaped control
    // character. An exit can also carry a diagnostic alongside that output.
    const output =
      outputBytes * (OUTPUT_CHUNK_OVERHEAD + JSON_BYTES_PER_CHAR) + MAX_TEXT * JSON_BYTES_PER_CHAR;
    return Math.max(payload, output) + MESSAGE_OVERHEAD;
  };
  return {
    student: bound(limits.payloadBytes, limits.outputBytes),
    grader: bound(Math.max(limits.payloadBytes, limits.graderArtifactBytes), MAX_LOG),
  };
}
