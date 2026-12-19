import { MAX_TEXT, truncate, type CallReply } from "@dp-wasm/core";
import { ExactScore } from "@dp-wasm/model";
import * as z from "zod";

import { SwiplBridgeMessageLimitError, type SwiplBridgeModule } from "./foreign-bridge.ts";

// Match the Elixir transfer limits. A list has elements and a tail at the
// same depth, and a dict has a tag and key/value children.
const NODE_LIMIT = 1_000_000;
const DEPTH_LIMIT = 10_000;
// A verdict can have explicit feedback, fallback text and a diagnostic.
// Allow two UTF-16 units per Prolog character and six JSON bytes per unit.
const RESULT_BYTES = 3 * MAX_TEXT * 2 * 6 + 256;

const Id = z.int().nonnegative();
const Slot = z
  .int()
  .min(0)
  .max(NODE_LIMIT - 1);
const Text = z.string().refine((value) => value.isWellFormed());
const ValueToken = z.union([
  z.tuple([z.literal("var"), Slot]),
  z.tuple([z.literal("nil")]),
  z.tuple([z.literal("string"), Text]),
  z.tuple([z.literal("number"), Text]),
  z.tuple([z.literal("atom"), Text]),
  z.tuple([
    z.literal("compound"),
    Text,
    z
      .int()
      .nonnegative()
      .max(NODE_LIMIT - 1),
  ]),
  z.tuple([
    z.literal("list"),
    z
      .int()
      .positive()
      .max(NODE_LIMIT - 2),
  ]),
  z.tuple([
    z.literal("dict"),
    z
      .int()
      .nonnegative()
      .max((NODE_LIMIT - 2) / 2),
  ]),
]);
type ValueToken = z.infer<typeof ValueToken>;
const GoalToken = z.union([ValueToken, z.tuple([z.literal("ref"), Slot, Id])]);
type GoalToken = z.infer<typeof GoalToken>;

const Term = z.array(ValueToken).min(1).max(NODE_LIMIT).refine(termShape);
const Goal = z.array(GoalToken).min(1).max(NODE_LIMIT).refine(termShape);

function termShape(tokens: GoalToken[]): boolean {
  const remaining = [1];
  for (const token of tokens) {
    while (remaining.at(-1) === 0) remaining.pop();
    const depth = remaining.length;
    const count = remaining[depth - 1];
    if (count === undefined || depth - 1 > DEPTH_LIMIT) return false;
    remaining[depth - 1] = count - 1;
    const children = childCount(token);
    if (children > 0) remaining.push(children);
  }
  return remaining.every((count) => count === 0);
}

function childCount(token: GoalToken): number {
  switch (token[0]) {
    case "compound":
      return token[2];
    case "list":
      return token[1] + 1;
    case "dict":
      return 2 * token[1] + 1;
    default:
      return 0;
  }
}

const Slots = z.array(z.tuple([Slot, z.enum(["value", "live", "detached"])])).max(NODE_LIMIT);
type Slots = z.infer<typeof Slots>;

function checkSlots(tokens: GoalToken[], slots: Slots): boolean {
  const vars = new Set<number>();
  for (const token of tokens) if (token[0] === "var") vars.add(token[1]);
  return slots.every(([id]) => vars.delete(id));
}

const Request = z.union([
  z
    .tuple([z.literal("open"), Goal, Slots, z.array(Id).max(NODE_LIMIT)])
    .refine(([, goal, slots, groups]) => {
      const inputs = new Set<number>();
      for (const token of goal) if (token[0] === "ref") inputs.add(token[1]);
      return (
        groups.every((_, index) => inputs.delete(index)) &&
        inputs.size === 0 &&
        checkSlots(goal, slots)
      );
    }),
  z.tuple([z.literal("next"), Id]),
  z.tuple([z.literal("close"), Id]),
  z
    .tuple([z.literal("fetch"), Id, Id, Term, Slots])
    .refine(([, , , pattern, slots]) => checkSlots(pattern, slots)),
]);
type Request = z.infer<typeof Request>;

const Bindings = Term.refine((tokens) => bindingCount(tokens) !== undefined);
const TransferFailure = z.enum(["limit", "cyclic", "attributed_variable", "blob", "unsupported"]);
const transferFailureDetails: Record<z.infer<typeof TransferFailure>, string> = {
  limit: `the reply exceeds the transfer limits (${String(NODE_LIMIT)} terms, nested ${String(DEPTH_LIMIT)} deep)`,
  cyclic: "the reply contains a cyclic term that cannot be transferred by value",
  attributed_variable:
    "the reply contains an attributed variable that cannot be transferred by value",
  blob: "the reply contains an opaque Prolog blob that cannot be transferred by value",
  unsupported: "the reply contains an unsupported term",
};
const Reply = z.union([
  z.tuple([z.literal("opened"), Id]),
  z.tuple([
    z.literal("answer"),
    Id,
    z.enum(["more", "last"]),
    Bindings,
    Id.nullable(),
    Id.nullable(),
  ]),
  z.tuple([z.literal("exhausted"), Id]),
  z.tuple([z.literal("exception"), Id, Term]),
  z.tuple([z.literal("transfer_error"), TransferFailure]),
  z.tuple([z.literal("closed"), Id]),
  z.tuple([z.literal("matched"), Bindings, Id.nullable(), Id.nullable()]),
  z.tuple([z.literal("mismatch")]),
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

export type StudentVmFailure = Exclude<CallReply["outcome"], "ok" | "invalid">;
type TransportReply = Uint8Array | StudentVmFailure | { error: string };

export class InvalidSwiplStudentReply extends Error {}

const Event = z.union([
  z.tuple([z.literal("call"), z.unknown()]),
  z.tuple([z.literal("done"), Result]),
  z.tuple([z.literal("invalid_reply"), Text]),
]);

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/**
 * Drive a grader engine via the fixed foreign calls. The caller supplies
 * the student transport.
 */
export async function runSwiplGrader(
  grader: SwiplBridgeModule,
  callStudent: (request: Uint8Array) => Promise<TransportReply>,
  payloadBytes: number,
  rejectReply?: (detail: string) => Promise<void>,
): Promise<SwiplBridgeResult> {
  const state: Session = { cursors: new Map(), snapshots: new Map() };
  const eventBytes = Math.max(payloadBytes + 16, RESULT_BYTES);
  const resume = (reply: Uint8Array) => grader.resumeGrader(reply, eventBytes);
  function readEvent(read: () => Uint8Array): z.infer<typeof Event> {
    for (;;) {
      try {
        return decode(read(), Event, "grader event", eventBytes);
      } catch (error) {
        if (!(error instanceof SwiplBridgeMessageLimitError)) throw error;
        // The foreign call has advanced the engine, but refused to copy an
        // oversized message out of Wasm. Case results are already bounded;
        // an oversized request can be rejected at its suspended call site.
        read = () => resume(graderException("payload too large"));
      }
    }
  }
  try {
    let event = readEvent(() => grader.firstGraderEvent(eventBytes));
    for (;;) {
      if (event[0] === "done") {
        const result = event[1];
        const failed =
          result[0] === "error" || (result[0] === "case" && result[2][0] === "grader_error");
        // A rejected close can leave cursors behind on a grader error;
        // the coordinator discards the student VM for that outcome.
        if (state.cursors.size !== 0 && !failed)
          throw new Error("SWI-Prolog grader left student cursors open");
        return result;
      }
      let reply: TransportReply;
      try {
        if (event[0] === "invalid_reply") throw new InvalidSwiplStudentReply(event[1]);
        const parsed = Request.safeParse(event[1]);
        if (!parsed.success) {
          event = readEvent(() => resume(graderException("invalid SWI-Prolog grader request")));
          continue;
        }
        const request = parsed.data;
        const payload = encoder.encode(JSON.stringify(request));
        if (payload.byteLength > payloadBytes) {
          event = readEvent(() => resume(graderException("payload too large")));
          continue;
        }
        const received = await callStudent(payload);
        reply =
          received instanceof Uint8Array
            ? acceptReply(request, received, payloadBytes, state)
            : received;
      } catch (error) {
        if (!(error instanceof InvalidSwiplStudentReply) || rejectReply === undefined) throw error;
        await rejectReply(error.message);
        reply = "protocol_error";
      }
      if (typeof reply === "string") {
        // Only the trusted transport can report terminal VM failures. Student
        // payloads still have to match Reply and the outstanding request.
        state.cursors.clear();
        state.snapshots.clear();
        event = readEvent(() => resume(encoder.encode(JSON.stringify(["vm_failure", reply]))));
      } else if (reply instanceof Uint8Array) {
        event = readEvent(() => resume(reply));
      } else {
        event = readEvent(() => resume(graderException(reply.error)));
      }
    }
  } finally {
    grader.stopGrader();
  }
}

function graderException(detail: string): Uint8Array {
  return encoder.encode(
    JSON.stringify(["grader_error", truncate(detail, MAX_TEXT).toWellFormed()]),
  );
}

function acceptReply(
  request: Request,
  bytes: Uint8Array,
  limit: number,
  state: Session,
): Uint8Array {
  try {
    const reply = decode(bytes, Reply, "student reply", limit);
    if (reply[0] === "transfer_error") throw new Error(transferFailureDetails[reply[1]]);
    checkReply(request, reply, state);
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
  return student.stepStudent(encode(request, payloadBytes), payloadBytes);
}

interface AnswerShape {
  value: number;
  live: number;
  detached: number;
}

interface Session {
  cursors: Map<number, AnswerShape>;
  snapshots: Map<number, number>;
}

function answerShape(slots: Slots): AnswerShape {
  const counts = { value: 0, live: 0, detached: 0 };
  for (const [, mode] of slots) counts[mode]++;
  return counts;
}

/** Counts the elements of the prefix-encoded Prolog list of bindings. */
function bindingCount(tokens: ValueToken[]): number | undefined {
  const list = tokens[0];
  if (list?.[0] === "nil") return 0;
  if (list?.[0] !== "list") return undefined;
  // Skip all elements and verify that the remaining tail is nil. A tail
  // could itself have children, so checking just the last token is insufficient.
  let index = 1;
  let remaining = list[1];
  while (remaining > 0) {
    const token = tokens[index++];
    if (token === undefined) return undefined;
    remaining += childCount(token) - 1;
  }
  return index === tokens.length - 1 && tokens[index]?.[0] === "nil" ? list[1] : undefined;
}

function checkReply(request: Request, reply: Reply, state: Session): void {
  const { cursors, snapshots } = state;
  switch (request[0]) {
    case "open": {
      if (reply[0] !== "opened") break;
      const [, id] = reply;
      if (cursors.has(id)) throw new Error("SWI-Prolog student reused an open cursor");
      const [, goal, slots, groups] = request;
      const widths = groups.map((snapshot) => snapshotWidth(snapshots, snapshot));
      for (const token of goal) {
        if (token[0] === "ref") checkHandleSlot(widths[token[1]], token[2]);
      }
      const shape = answerShape(slots);
      shape.live += widths.reduce((total, width) => total + width, 0);
      cursors.set(id, shape);
      return;
    }
    case "next": {
      const [, id] = request;
      if (reply[1] !== id) break;
      const shape = cursors.get(id);
      if (shape === undefined) throw new Error("SWI-Prolog replied for an unknown cursor");
      switch (reply[0]) {
        case "answer":
          checkAnswer(shape, reply[3], reply[4], reply[5], snapshots);
          if (reply[2] === "last") cursors.delete(id);
          return;
        case "exhausted":
        case "exception":
          cursors.delete(id);
          return;
      }
      break;
    }
    case "close": {
      if (
        (reply[0] === "closed" || reply[0] === "exception") &&
        reply[1] === request[1] &&
        cursors.delete(reply[1])
      )
        return;
      break;
    }
    case "fetch": {
      const [, snapshot, slot, , slots] = request;
      const width = snapshotWidth(snapshots, snapshot);
      checkHandleSlot(width, slot);
      if (reply[0] === "mismatch") return;
      if (reply[0] === "matched") {
        const shape = answerShape(slots);
        if (shape.live > 0) shape.live += width;
        checkAnswer(shape, reply[1], reply[2], reply[3], snapshots);
        return;
      }
      break;
    }
  }
  throw new Error("SWI-Prolog reply does not match the request");
}

function snapshotWidth(snapshots: Map<number, number>, snapshot: number): number {
  const width = snapshots.get(snapshot);
  if (width === undefined) throw new Error("SWI-Prolog requested an unknown snapshot");
  return width;
}

function checkHandleSlot(width: number | undefined, slot: number): void {
  if (width === undefined || slot >= width)
    throw new Error("SWI-Prolog requested an unknown handle slot");
}

function checkAnswer(
  shape: AnswerShape,
  values: ValueToken[],
  live: number | null,
  detached: number | null,
  snapshots: Map<number, number>,
): void {
  if (bindingCount(values) !== shape.value)
    throw new Error("SWI-Prolog student returned the wrong number of bindings");
  if (
    (live === null) !== (shape.live === 0) ||
    (detached === null) !== (shape.detached === 0) ||
    (live !== null && (live === detached || snapshots.has(live))) ||
    (detached !== null && snapshots.has(detached))
  ) {
    throw new Error("SWI-Prolog student returned invalid snapshots");
  }
  if (live !== null) snapshots.set(live, shape.live);
  if (detached !== null) snapshots.set(detached, shape.detached);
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
