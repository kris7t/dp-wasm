/**
 * Grader protocol: requests a grader VM sends to the host, and the replies.
 *
 * Call payloads are serialized terms in the assignment's codec. The host never
 * decodes them; it only enforces size limits. Language-level errors raised by
 * student code (exceptions, throws, exits) are part of the payload, not of the
 * protocol.
 */
import { ExactScore, Required } from "@dp-wasm/model";
import * as z from "zod";

/** Serialization of call payloads, chosen per assignment. */
export const Codec = z.enum(["etf", "prolog-text", "json"]);
export type Codec = z.infer<typeof Codec>;

export const Bytes = z.custom<Uint8Array>((value) => value instanceof Uint8Array, {
  error: "expected a Uint8Array",
});
export type Bytes = z.infer<typeof Bytes>;

const testFields = {
  name: z.string().min(1).max(500),
  maxScore: ExactScore.nonnegative().max(1e6),
  required: Required.optional(),
  /** May only lower the assignment's cumulative student VM budget. */
  timeoutMs: z.int().positive().optional(),
  /** Overrides the assignment's wall-clock budget for this test case. */
  graderTimeoutMs: z.int().positive().optional(),
};

const requiredScoreWithinMax = (test: { maxScore: number; required?: Required | undefined }) =>
  typeof test.required !== "number" || test.required <= test.maxScore;
const requiredScoreAboveMax = {
  error: "a required score must be at most the maximum score",
  path: ["required"],
};

export const BeginTestRequest = z
  .strictObject({ type: z.literal("beginTest"), ...testFields })
  .refine(requiredScoreWithinMax, requiredScoreAboveMax);
export type BeginTestRequest = z.infer<typeof BeginTestRequest>;

/**
 * A test a grader defines, as compiling the grader reports it: what its
 * `beginTest` will request, under the same constraints, so a plan can be
 * checked before any job runs it.
 */
export const PlannedTest = z
  .strictObject(testFields)
  .refine(requiredScoreWithinMax, requiredScoreAboveMax);
export type PlannedTest = Readonly<z.infer<typeof PlannedTest>>;

/**
 * A test as a runtime reports it from compiling a grader: shaped like a
 * {@link PlannedTest}, but unchecked until `checkPlan` parses it as one.
 */
export const ReportedTest = z.strictObject({
  name: z.string(),
  maxScore: z.number(),
  required: z.union([z.literal(true), z.number()]).optional(),
  timeoutMs: z.number().optional(),
  graderTimeoutMs: z.number().optional(),
});
export type ReportedTest = z.infer<typeof ReportedTest>;

export const CallRequest = z.strictObject({
  type: z.literal("call"),
  testId: z.string(),
  payload: Bytes,
});
export type CallRequest = z.infer<typeof CallRequest>;

/**
 * How the grader ended a test. Its verdict is the grader's, not inferred
 * from the score: a zero-point test passes or fails at the same score.
 */
export const TestOutcome = z.discriminatedUnion("kind", [
  /** Passed, with the full score. */
  z.strictObject({ kind: z.literal("pass") }),
  /** Failed, with no score. */
  z.strictObject({ kind: z.literal("fail") }),
  /**
   * A score, clamped to `[0, maxScore]` and rounded to a micropoint (see
   * `roundScore`): a pass if it is the maximum.
   */
  z.strictObject({ kind: z.literal("score"), score: z.number() }),
  /**
   * The grader failed in the test: an exception other than a failed
   * assertion, or a body that returned no result, and where in the grader.
   */
  z.strictObject({ kind: z.literal("grader_error"), error: z.string().max(100_000) }),
]);
export type TestOutcome = z.infer<typeof TestOutcome>;

export const EndTestRequest = z.strictObject({
  type: z.literal("endTest"),
  testId: z.string(),
  outcome: TestOutcome,
  feedback: z.string().max(100_000).optional(),
});
export type EndTestRequest = z.infer<typeof EndTestRequest>;

/**
 * Reports that a call's `ok` payload was invalid, as only the grader can
 * tell: not in the codec, or not a reply to the call. Like an invalid reply
 * the host detects itself, it is the student VM's doing: the host records the
 * test as crashed and stops the VM, so later calls in the test fail with
 * `protocol_error`.
 */
export const RejectReplyRequest = z.strictObject({
  type: z.literal("rejectReply"),
  testId: z.string(),
  detail: z.string().max(1000),
});
export type RejectReplyRequest = z.infer<typeof RejectReplyRequest>;

export const GraderRequest = z.discriminatedUnion("type", [
  BeginTestRequest,
  CallRequest,
  RejectReplyRequest,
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

export const RejectReplyReply = z.union([z.strictObject({ ok: z.literal(true) }), ErrorReply]);
export type RejectReplyReply = z.infer<typeof RejectReplyReply>;

export const EndTestReply = z.union([z.strictObject({ ok: z.literal(true) }), ErrorReply]);
export type EndTestReply = z.infer<typeof EndTestReply>;

export const GraderReply = z.union([BeginTestReply, CallReply, RejectReplyReply, EndTestReply]);
export type GraderReply = z.infer<typeof GraderReply>;

/** The host side of the grader protocol. */
export interface GraderHost {
  beginTest(request: BeginTestRequest): Promise<BeginTestReply>;
  call(request: CallRequest): Promise<CallReply>;
  rejectReply(request: RejectReplyRequest): Promise<RejectReplyReply>;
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
    case "rejectReply":
      return host.rejectReply(request);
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
    case "rejectReply":
      return RejectReplyReply;
    case "endTest":
      return EndTestReply;
  }
}
