/**
 * Grader protocol: requests a grader VM sends to the host, and the replies.
 * Payloads are serialized terms in the assignment's codec; the host never
 * decodes them, it only enforces size limits.
 */

/** Serialization of call payloads, chosen per assignment. */
export type Codec = "etf" | "prolog-text" | "json";

export interface BeginTestRequest {
  type: "beginTest";
  name: string;
  maxScore: number;
  /** May only lower the assignment's default test timeout. */
  timeoutMs?: number;
}

export interface CallRequest {
  type: "call";
  testId: string;
  payload: Uint8Array;
}

export interface EndTestRequest {
  type: "endTest";
  testId: string;
  score: number;
  feedback?: string;
}

export type GraderRequest = BeginTestRequest | CallRequest | EndTestRequest;

/**
 * Reply to a call. `ok` and `exception` come from the (untrusted) student-side
 * stub; the other outcomes are determined by the host.
 */
export type CallReply =
  | { outcome: "ok"; payload: Uint8Array; output: string }
  | { outcome: "exception"; kind: string; message: string; output: string }
  | { outcome: "timeout" }
  | { outcome: "crashed" }
  | { outcome: "output_limit" }
  | { outcome: "protocol_error" };
