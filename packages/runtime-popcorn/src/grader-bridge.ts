/**
 * Translates between the `Sandbox` Elixir library's events and the grader
 * protocol. Events arrive through Popcorn's `onEvent` as plain objects with
 * snake_case keys; replies go back to the requesting process with `trySend`.
 */
import { MAX_TEXT, truncate } from "@dp-wasm/core";
import {
  type BeginTestReply,
  type CallReply,
  type EndTestReply,
  type GraderHost,
  type GraderRequest,
  Timeout,
} from "@dp-wasm/protocol";
import * as z from "zod";

import { decodeBase64, toBase64 } from "./base64.ts";

const Envelope = z.object({
  id: z.number(),
  /** A Popcorn `Pid` object; only used as a reply target. */
  reply_to: z.custom<object>((value) => typeof value === "object" && value !== null),
});

const Event = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("beginTest"),
    id: z.number(),
    reply_to: z.unknown(),
    name: z.string(),
    max_score: z.number(),
    required: z.union([z.literal(true), z.number()]).optional(),
    timeout_ms: Timeout.optional(),
    grader_timeout_ms: Timeout.optional(),
  }),
  z.strictObject({
    type: z.literal("call"),
    id: z.number(),
    reply_to: z.unknown(),
    test_id: z.string(),
    payload: z.string(),
  }),
  z.strictObject({
    type: z.literal("rejectReply"),
    id: z.number(),
    reply_to: z.unknown(),
    test_id: z.string(),
    detail: z.string(),
  }),
  z.strictObject({
    type: z.literal("endTest"),
    id: z.number(),
    reply_to: z.unknown(),
    test_id: z.string(),
    outcome: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("pass") }),
      z.strictObject({ kind: z.literal("fail") }),
      z.strictObject({ kind: z.literal("score"), score: z.number() }),
      z.strictObject({ kind: z.literal("grader_error"), error: z.string() }),
    ]),
    feedback: z.string().optional(),
  }),
]);

type Reply = Record<string, unknown>;

/**
 * Handles one event from a grader VM. Returns the reply target and the reply,
 * or `null` for events that are not grader requests.
 */
export async function handleGraderEvent(
  host: GraderHost,
  event: unknown,
  payloadBytes: number,
): Promise<{ target: object; reply: Reply } | null> {
  const envelope = Envelope.safeParse(event);
  if (!envelope.success) return null;
  const { id, reply_to: target } = envelope.data;

  const parsed = Event.safeParse(event);
  if (!parsed.success) {
    return {
      target,
      reply: { id, ok: false, error: `invalid request: ${z.prettifyError(parsed.error)}` },
    };
  }

  const request = toRequest(parsed.data, payloadBytes);
  if (request === "too_large") {
    return { target, reply: { id, outcome: "invalid", error: "payload too large" } };
  }
  if (request === "invalid") {
    return { target, reply: { id, outcome: "invalid", error: "invalid payload" } };
  }

  try {
    return { target, reply: { id, ...(await dispatch(host, request)) } };
  } catch (error) {
    return { target, reply: { id, ok: false, error: `internal error: ${String(error)}` } };
  }
}

function toRequest(
  event: z.infer<typeof Event>,
  payloadBytes: number,
): GraderRequest | "too_large" | "invalid" {
  switch (event.type) {
    case "beginTest":
      return {
        type: "beginTest",
        name: event.name,
        maxScore: event.max_score,
        ...(event.required === undefined ? {} : { required: event.required }),
        ...(event.timeout_ms === undefined ? {} : { timeoutMs: event.timeout_ms }),
        ...(event.grader_timeout_ms === undefined
          ? {}
          : { graderTimeoutMs: event.grader_timeout_ms }),
      };
    case "call": {
      const payload = decodeBase64(event.payload, payloadBytes);
      if (payload.kind !== "decoded") return payload.kind;
      return { type: "call", testId: event.test_id, payload: payload.bytes };
    }
    case "rejectReply":
      return { type: "rejectReply", testId: event.test_id, detail: event.detail.slice(0, 1000) };
    case "endTest":
      return {
        type: "endTest",
        testId: event.test_id,
        // Bounded here, so that the message to the coordinator is.
        outcome:
          event.outcome.kind === "grader_error"
            ? { kind: "grader_error", error: truncate(event.outcome.error, MAX_TEXT) }
            : event.outcome,
        ...(event.feedback === undefined ? {} : { feedback: truncate(event.feedback, MAX_TEXT) }),
      };
  }
}

async function dispatch(host: GraderHost, request: GraderRequest): Promise<Reply> {
  switch (request.type) {
    case "beginTest":
      return beginTestReply(await host.beginTest(request));
    case "call":
      return callReply(await host.call(request));
    case "rejectReply":
      return await host.rejectReply(request);
    case "endTest":
      return endTestReply(await host.endTest(request));
  }
}

function beginTestReply(reply: BeginTestReply): Reply {
  return reply.ok ? { ok: true, test_id: reply.testId } : reply;
}

function callReply(reply: CallReply): Reply {
  return reply.outcome === "ok" ? { outcome: "ok", payload: toBase64(reply.payload) } : reply;
}

function endTestReply(reply: EndTestReply): Reply {
  return reply;
}
