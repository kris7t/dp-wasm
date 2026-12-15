import { MAX_TEXT } from "@dp-wasm/core";
import { ExactScore } from "@dp-wasm/model";
import * as z from "zod";

import type { SwiplBridgeModule } from "./foreign-bridge.ts";

const NODE_LIMIT = 4096;
const DEPTH_LIMIT = 64;
// A verdict can have explicit feedback, fallback text and a diagnostic.
// Allow two UTF-16 units per Prolog character and six JSON bytes per unit.
const RESULT_BYTES = 3 * MAX_TEXT * 2 * 6 + 256;

const Cursor = z.int().nonnegative();
const Slot = z
  .int()
  .min(0)
  .max(NODE_LIMIT - 1);
const Text = z.string().refine((value) => value.isWellFormed());
const Token = z.union([
  z.tuple([z.literal("var"), Slot]),
  z.tuple([z.literal("nil")]),
  z.tuple([z.literal("string"), Text]),
  z.tuple([z.literal("number"), Text]),
  z.tuple([z.literal("atom"), Text]),
  z.tuple([z.literal("compound"), Text, z.int().min(1).max(64)]),
]);
type Token = z.infer<typeof Token>;

const Term = z
  .array(Token)
  .min(1)
  .max(NODE_LIMIT)
  .refine((tokens) => {
    const remaining = [1];
    for (const token of tokens) {
      while (remaining.at(-1) === 0) remaining.pop();
      const depth = remaining.length;
      const count = remaining[depth - 1];
      if (count === undefined || depth > DEPTH_LIMIT) return false;
      remaining[depth - 1] = count - 1;
      if (token[0] === "compound") remaining.push(token[2]);
    }
    return remaining.every((count) => count === 0);
  });

const Request = z.union([
  z.tuple([z.literal("open"), Term, z.array(Slot).max(NODE_LIMIT)]),
  z.tuple([z.literal("next"), Cursor]),
  z.tuple([z.literal("close"), Cursor]),
]);
type Request = z.infer<typeof Request>;

const Reply = z.union([
  z.tuple([z.literal("opened"), Cursor]),
  z.tuple([
    z.literal("answer"),
    Cursor,
    z.enum(["more", "last"]),
    Term.refine((tokens) => bindingCount(tokens) !== undefined),
  ]),
  z.tuple([z.literal("exhausted"), Cursor]),
  z.tuple([z.literal("exception"), Cursor, Term]),
  z.tuple([z.literal("transfer_error"), Cursor]),
  z.tuple([z.literal("closed"), Cursor]),
]);
type Reply = z.infer<typeof Reply>;

const Verdict = z.union([
  z.tuple([z.enum(["pass", "fail"])]),
  z.tuple([z.literal("score"), z.number()]),
  z.tuple([z.literal("grader_error"), Text]),
]);
const Feedback = z.union([z.null(), z.literal(false), Text]);
const CaseResult = z.tuple([
  z.literal("case"),
  ExactScore.nonnegative().max(1e6),
  Verdict,
  Feedback,
  Feedback,
  z.union([z.null(), Text]),
]);

const Result = z.union([
  z.tuple([z.enum(["passed", "failed", "nondeterministic"])]),
  z.tuple([z.literal("error"), Text]),
  CaseResult,
]);
export type SwiplBridgeResult = z.infer<typeof Result>;

export class InvalidSwiplStudentReply extends Error {}

const Event = z.union([
  z.tuple([z.literal("call"), Request]),
  z.tuple([z.literal("done"), Result]),
]);

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/**
 * Drive a grader engine via the fixed foreign calls. The caller supplies
 * the student transport.
 */
export async function runSwiplGrader(
  grader: SwiplBridgeModule,
  callStudent: (request: Uint8Array) => Promise<Uint8Array>,
  payloadBytes: number,
): Promise<SwiplBridgeResult> {
  const cursors = new Map<number, number>();
  const eventBytes = Math.max(payloadBytes + 16, RESULT_BYTES);
  try {
    let bytes = grader.firstGraderEvent(eventBytes);
    for (;;) {
      const event = decode(bytes, Event, "grader event", eventBytes);
      if (event[0] === "done") {
        if (cursors.size !== 0) throw new Error("SWI-Prolog grader left student cursors open");
        return event[1];
      }
      const request = event[1];
      const replyBytes = await callStudent(encode(request, payloadBytes));
      const reply = acceptReply(request, replyBytes, payloadBytes, cursors);
      bytes = grader.resumeGrader(reply, eventBytes);
    }
  } finally {
    grader.stopGrader();
  }
}

function acceptReply(
  request: Request,
  bytes: Uint8Array,
  limit: number,
  cursors: Map<number, number>,
): Uint8Array {
  try {
    const reply = decode(bytes, Reply, "student reply", limit);
    checkReply(request, reply);
    trackCursor(cursors, request, reply);
    // Re-encode validated arrays before the Prolog JSON parser sees them.
    // This also normalizes alternate JSON spellings of cursor integers.
    return encode(reply, limit);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new InvalidSwiplStudentReply(error.message, { cause: error });
  }
}

/** Run one bridge request in a student instance with a loaded submission. */
export function callSwiplStudent(
  student: SwiplBridgeModule,
  bytes: Uint8Array,
  payloadBytes: number,
): Uint8Array {
  const request = decode(bytes, Request, "student request", payloadBytes);
  const response = student.stepStudent(encode(request, payloadBytes), payloadBytes);
  const reply = decode(response, Reply, "student reply", payloadBytes);
  checkReply(request, reply);
  return response;
}

function trackCursor(cursors: Map<number, number>, request: Request, reply: Reply): void {
  const id = reply[1];
  if (request[0] === "open") {
    if (cursors.has(id)) throw new Error("SWI-Prolog student reused an open cursor");
    cursors.set(id, request[2].length);
    return;
  }
  const count = cursors.get(id);
  if (count === undefined) throw new Error("SWI-Prolog replied for an unknown cursor");
  if (reply[0] === "answer" && bindingCount(reply[3]) !== count) {
    throw new Error("SWI-Prolog student returned the wrong number of bindings");
  }
  if (reply[0] !== "answer" || reply[2] === "last") cursors.delete(id);
}

/** Counts the elements of the prefix-encoded Prolog list of bindings. */
function bindingCount(tokens: Token[]): number | undefined {
  let index = 0;
  let count = 0;
  for (;;) {
    const list = tokens[index++];
    if (list?.[0] === "nil") return count;
    if (list?.[0] !== "compound" || list[1] !== "[|]" || list[2] !== 2) return undefined;
    // Skip one complete element. The term schema has already checked its structure.
    let remaining = 1;
    while (remaining > 0) {
      const token = tokens[index++];
      if (token === undefined) return undefined;
      remaining -= 1;
      if (token[0] === "compound") remaining += token[2];
    }
    count += 1;
  }
}

function checkReply(request: Request, reply: Reply): void {
  switch (request[0]) {
    case "open":
      if (reply[0] === "opened") return;
      break;
    case "next":
      if (reply[1] === request[1] && reply[0] !== "opened" && reply[0] !== "closed") return;
      break;
    case "close":
      if (reply[0] === "closed" && reply[1] === request[1]) return;
      break;
  }
  throw new Error("SWI-Prolog reply does not match the request");
}

function decode<T>(bytes: Uint8Array, schema: z.ZodType<T>, name: string, limit: number): T {
  if (bytes.byteLength > limit) throw new Error(`SWI-Prolog ${name} exceeds its limit`);
  let json: unknown;
  try {
    json = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error(`invalid SWI-Prolog ${name} JSON`);
  }
  const result = schema.safeParse(json);
  if (!result.success) throw new Error(`invalid SWI-Prolog ${name}`);
  return result.data;
}

function encode(message: unknown, limit: number): Uint8Array {
  const bytes = encoder.encode(JSON.stringify(message));
  if (bytes.byteLength > limit) throw new Error("SWI-Prolog bridge message exceeds its limit");
  return bytes;
}
