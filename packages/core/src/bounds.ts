import type { Limits } from "@dp-wasm/protocol";

import type { VmRole } from "./vm.ts";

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
 * The largest message a host process of each role sends when it keeps to
 * `limits` (in JSON, with bytes as base64): one payload (for grader host
 * processes, possibly a compiled grader), a VM's output, the kept
 * diagnostics, and one text such as feedback. A coordinator can refuse
 * anything larger before reading it. Compiled submissions stay in their host
 * process, so only grader host processes need room for a large artifact.
 */
export function maxMessageBytes(
  limits: Pick<Limits, "payloadBytes" | "graderArtifactBytes" | "outputBytes">,
): Record<VmRole, number> {
  const texts = Math.max(limits.outputBytes, MAX_LOG) + MAX_DIAGNOSTICS * MAX_TEXT + MAX_TEXT;
  const bound = (bytes: number) =>
    Math.ceil(bytes / 3) * 4 + JSON_BYTES_PER_CHAR * texts + MESSAGE_OVERHEAD;
  return {
    student: bound(limits.payloadBytes),
    grader: bound(Math.max(limits.payloadBytes, limits.graderArtifactBytes)),
  };
}
