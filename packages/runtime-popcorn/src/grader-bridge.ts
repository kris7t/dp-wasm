/**
 * Translates between the `Grader` Elixir library's events and the grader
 * protocol. Events arrive through Popcorn's `onEvent` as plain objects with
 * snake_case keys; replies go back to the requesting process with `trySend`.
 */
import { type CallReply, type GraderHost, GraderRequest, MAX_TEXT, truncate } from "@dp-wasm/core";
import * as z from "zod";

import { decodeBase64, toBase64 } from "./base64.ts";

const Envelope = z.object({
  id: z.number(),
  run: z.int().positive(),
  /** A Popcorn `Pid` object; only used as a reply target. */
  reply_to: z.custom<object>((value) => typeof value === "object" && value !== null),
});

const Event = z.discriminatedUnion("type", [
  z.strictObject({
    ...Envelope.shape,
    type: z.literal("beginTest"),
    index: z.int().nonnegative(),
  }),
  z.strictObject({
    ...Envelope.shape,
    type: z.literal("call"),
    payload: z.string(),
  }),
  z.strictObject({
    ...Envelope.shape,
    type: z.literal("rejectReply"),
    detail: z.string(),
  }),
  z.strictObject({
    ...Envelope.shape,
    type: z.literal("endTest"),
    outcome: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("pass") }),
      z.strictObject({ kind: z.literal("fail") }),
      z.strictObject({ kind: z.literal("score"), score: z.number() }),
      z.strictObject({ kind: z.literal("grader_error"), error: z.string() }),
    ]),
    feedback: z.string().optional(),
    failure_feedback: z.string().optional(),
  }),
]);

type Reply = Record<string, unknown>;

/**
 * Binds grader events to one invocation. A VM can be reused while processes
 * from a preceding invocation are still alive.
 */
export function graderEventHandler(host: GraderHost, run: number, payloadBytes: number) {
  let began = false;
  let testId: string | undefined;
  return async (event: unknown): Promise<{ target: object; reply: Reply } | null> => {
    const envelope = Envelope.safeParse(event);
    if (!envelope.success || envelope.data.run !== run) return null;
    const { id, reply_to: target } = envelope.data;
    const respond = (reply: Reply) => ({ target, reply: { id, ...reply } });

    const parsed = Event.safeParse(event);
    if (!parsed.success) {
      return respond({ ok: false, error: `invalid request: ${z.prettifyError(parsed.error)}` });
    }

    const message = parsed.data;
    try {
      if (message.type === "beginTest") {
        if (began) return respond({ ok: false, error: "test already started" });
        began = true;
        const reply = await host.beginTest({ type: "beginTest", index: message.index });
        if (!reply.ok) return respond(reply);
        testId = reply.testId;
        return respond({ ok: true });
      }

      if (testId === undefined) return respond({ ok: false, error: "test is not open" });
      const request = toRequest(message, testId, payloadBytes);
      if (request === "too_large") {
        return respond({ outcome: "invalid", error: "payload too large" });
      }
      if (request === "invalid") {
        return respond({ outcome: "invalid", error: "invalid payload" });
      }
      const checked = GraderRequest.safeParse(request);
      if (!checked.success) {
        return respond({ ok: false, error: `invalid request: ${z.prettifyError(checked.error)}` });
      }
      return respond(await dispatch(host, checked.data));
    } catch (error) {
      return respond({ ok: false, error: `internal error: ${String(error)}` });
    }
  };
}

function toRequest(
  event: Exclude<z.infer<typeof Event>, { type: "beginTest" }>,
  testId: string,
  payloadBytes: number,
): z.input<typeof GraderRequest> | "too_large" | "invalid" {
  switch (event.type) {
    case "call": {
      const payload = decodeBase64(event.payload, payloadBytes);
      if (payload.kind !== "decoded") return payload.kind;
      return { type: "call", testId, payload: payload.bytes };
    }
    case "rejectReply":
      return { type: "rejectReply", testId, detail: event.detail.slice(0, 1000) };
    case "endTest":
      return {
        type: "endTest",
        testId,
        // Bounded here, so that the message to the coordinator is.
        outcome:
          event.outcome.kind === "grader_error"
            ? { kind: "grader_error", error: truncate(event.outcome.error, MAX_TEXT) }
            : event.outcome,
        ...(event.feedback === undefined ? {} : { feedback: truncate(event.feedback, MAX_TEXT) }),
        ...(event.failure_feedback === undefined
          ? {}
          : { failureFeedback: truncate(event.failure_feedback, MAX_TEXT) }),
      };
  }
}

async function dispatch(host: GraderHost, request: GraderRequest): Promise<Reply> {
  switch (request.type) {
    case "beginTest":
      throw new Error("unexpected beginTest request");
    case "call":
      return callReply(await host.call(request));
    case "rejectReply":
      return await host.rejectReply(request);
    case "endTest":
      return await host.endTest(request);
  }
}

function callReply(reply: CallReply): Reply {
  return reply.outcome === "ok" ? { outcome: "ok", payload: toBase64(reply.payload) } : reply;
}
