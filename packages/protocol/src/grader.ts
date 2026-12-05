/**
 * Grader protocol: requests a grader VM sends to the host, and the replies.
 *
 * Call payloads are serialized terms in the assignment's codec. The host never
 * decodes them; it only enforces size limits. Language-level errors raised by
 * student code (exceptions, throws, exits) are part of the payload, not of the
 * protocol.
 */
import * as z from "zod";

/** Serialization of call payloads, chosen per assignment. */
export const Codec = z.enum(["etf", "prolog-text", "json"]);
export type Codec = z.infer<typeof Codec>;

export const Bytes = z.custom<Uint8Array>((value) => value instanceof Uint8Array, {
  error: "expected a Uint8Array",
});
export type Bytes = z.infer<typeof Bytes>;

export const BeginTestRequest = z.strictObject({
  type: z.literal("beginTest"),
  name: z.string().min(1).max(500),
  maxScore: z.number().nonnegative().max(1e6),
  /** May only lower the assignment's cumulative student VM budget. */
  timeoutMs: z.int().positive().optional(),
  /** Overrides the assignment's wall-clock budget for this test case. */
  graderTimeoutMs: z.int().positive().optional(),
});
export type BeginTestRequest = z.infer<typeof BeginTestRequest>;

/**
 * A test a grader defines, as compiling the grader reports it: what its
 * `beginTest` will request, under the same constraints, so a plan can be
 * checked before any job runs it.
 */
export const PlannedTest = BeginTestRequest.omit({ type: true });
export type PlannedTest = z.infer<typeof PlannedTest>;

export const CallRequest = z.strictObject({
  type: z.literal("call"),
  testId: z.string(),
  payload: Bytes,
});
export type CallRequest = z.infer<typeof CallRequest>;

export const EndTestRequest = z.strictObject({
  type: z.literal("endTest"),
  testId: z.string(),
  score: z.number(),
  feedback: z.string().max(100_000).optional(),
  /**
   * The grader failed in the test: an exception other than a failed
   * assertion, or a body that returned no result, and where in the grader.
   */
  graderError: z.string().max(100_000).optional(),
});
export type EndTestRequest = z.infer<typeof EndTestRequest>;

export const GraderRequest = z.discriminatedUnion("type", [
  BeginTestRequest,
  CallRequest,
  EndTestRequest,
]);
export type GraderRequest = z.infer<typeof GraderRequest>;

const ErrorReply = z.strictObject({ ok: z.literal(false), error: z.string() });

export const BeginTestReply = z.union([
  z.strictObject({ ok: z.literal(true), testId: z.string() }),
  ErrorReply,
]);
export type BeginTestReply = z.infer<typeof BeginTestReply>;

/**
 * Reply to a call. Only `ok` carries data from the (untrusted) student VM; the
 * other outcomes are decided by the host. `invalid` reports misuse of the
 * protocol by the grader, such as an unknown test id.
 */
export const CallReply = z.union([
  z.strictObject({ outcome: z.literal("ok"), payload: Bytes }),
  z.strictObject({ outcome: z.enum(["timeout", "crashed", "output_limit", "protocol_error"]) }),
  z.strictObject({ outcome: z.literal("invalid"), error: z.string() }),
]);
export type CallReply = z.infer<typeof CallReply>;

export const EndTestReply = z.union([z.strictObject({ ok: z.literal(true) }), ErrorReply]);
export type EndTestReply = z.infer<typeof EndTestReply>;

export const GraderReply = z.union([BeginTestReply, CallReply, EndTestReply]);
export type GraderReply = z.infer<typeof GraderReply>;

/** The host side of the grader protocol. */
export interface GraderHost {
  beginTest(request: BeginTestRequest): Promise<BeginTestReply>;
  call(request: CallRequest): Promise<CallReply>;
  endTest(request: EndTestRequest): Promise<EndTestReply>;
}

/** Dispatches a request to the matching {@link GraderHost} method. */
export function dispatchGraderRequest(
  host: GraderHost,
  request: GraderRequest,
): Promise<GraderReply> {
  switch (request.type) {
    case "beginTest":
      return host.beginTest(request);
    case "call":
      return host.call(request);
    case "endTest":
      return host.endTest(request);
  }
}

/** Reply schema matching a request type, for validating replies that cross a trust boundary. */
export function graderReplySchema(type: GraderRequest["type"]): z.ZodType<GraderReply> {
  switch (type) {
    case "beginTest":
      return BeginTestReply;
    case "call":
      return CallReply;
    case "endTest":
      return EndTestReply;
  }
}
