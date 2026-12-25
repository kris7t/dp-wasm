/**
 * Requests to a VM's `dp_runner` server (`DpPopcorn.Server` in `elixir/`)
 * and the replies it sends, sent with Popcorn's `call`. Binary data travels
 * as base64, since Popcorn's bridge has no byte type. Student code can
 * redefine the server, so no reply is trusted: each is checked against its
 * schema.
 */
import {
  type GraderCode,
  type LanguageRequest,
  MAX_TEXT,
  type ReportedTest,
  truncate,
} from "@dp-wasm/core";
import { CompileDiagnostic, Timeout } from "@dp-wasm/model";
import * as z from "zod";

import { toBase64 } from "./base64.ts";

/** A request, and the schema its reply must match. */
export interface RunnerRequest<T> {
  /** `[operation, ...arguments]`. */
  readonly message: readonly [string, ...unknown[]];
  readonly reply: z.ZodType<T>;
}

const FailureReply = z.strictObject({
  ok: z.literal(false),
  error: z.string().transform((error) => truncate(error, MAX_TEXT)),
});
const Diagnostics = z.array(CompileDiagnostic);
const CompileReply = z.union([
  z.strictObject({ ok: z.literal(true), artifact: z.string(), diagnostics: Diagnostics }),
  z.strictObject({ ok: z.literal(false), diagnostics: Diagnostics }),
]);
const StatusReply = z.union([z.strictObject({ ok: z.literal(true) }), FailureReply]);
const CallReply = z.strictObject({ payload: z.string() });
// The compiled plan is the only message carrying test settings. Parse its
// durations like the manifest's. The core checks the plan with checkPlan.
const PlannedTestReply = z
  .strictObject({
    name: z.string(),
    max_score: z.number(),
    required: z.union([z.literal(true), z.number()]).optional(),
    timeout: Timeout.optional(),
    grader_timeout: Timeout.optional(),
  })
  .transform((test): ReportedTest => ({
    name: test.name,
    maxScore: test.max_score,
    ...(test.required === undefined ? {} : { required: test.required }),
    ...(test.timeout === undefined ? {} : { timeoutMs: test.timeout }),
    ...(test.grader_timeout === undefined ? {} : { graderTimeoutMs: test.grader_timeout }),
  }));
const CompileGraderReply = z.union([
  z.strictObject({
    ok: z.literal(true),
    artifact: z.string(),
    modules: z.array(z.string()),
    tests: z.array(PlannedTestReply),
  }),
  FailureReply,
]);
const ResetReply = z.strictObject({ ok: z.boolean() });

/** Compiles a submission (student VM); the artifact is base64. */
export function compile(source: string, fileName: string) {
  return request(CompileReply, "compile", source, fileName);
}

/** Loads a compiled submission and starts a test's session (student VM). */
export function load(artifact: Uint8Array) {
  return request(StatusReply, "load", toBase64(artifact));
}

/** A call to the loaded submission (student VM); the reply's payload is base64. */
export function call(payload: Uint8Array) {
  return request(CallReply, "call", toBase64(payload));
}

/**
 * Compiles a grader and returns its plan (grader VM): its artifact is the
 * script's module's BEAM binary and its modules the other modules', base64.
 */
export function compileGrader(code: GraderCode) {
  return request(
    CompileGraderReply,
    "compileGrader",
    code.source,
    code.fileName,
    code.include.map((file) => [file.fileName, file.source]),
    (code.compileOnly ?? []).map((file) => [file.fileName, file.source]),
  );
}

/** Runs test number `test` of a compiled grader (grader VM). */
export function grade(
  artifact: Uint8Array,
  modules: readonly Uint8Array[],
  test: number,
  run: number,
) {
  return request(StatusReply, "grade", toBase64(artifact), modules.map(toBase64), test, run);
}

/** Undoes what the tests since the last reset left behind (see `DpPopcorn.Reset`). */
export function reset() {
  return request(ResetReply, "reset");
}

const LanguageReply = z.union([
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  FailureReply,
]);

/** A request of the editor's (language VM); whoever asked checks its value. */
export function language(asked: LanguageRequest) {
  switch (asked.op) {
    case "complete":
    case "hover":
    case "signature":
      return request(LanguageReply, asked.op, asked.source, asked.line, asked.column);
    case "format":
      return request(LanguageReply, "format", asked.source);
    case "check":
      return request(LanguageReply, "check", asked.epoch, asked.source, asked.fileName);
  }
}

/** Ends the check of `epoch`, if it still runs: its reply isn't `ok`, then. */
export function cancelCheck(epoch: number) {
  return request(LanguageReply, "cancelCheck", epoch);
}

function request<T>(reply: z.ZodType<T>, operation: string, ...args: unknown[]): RunnerRequest<T> {
  return { message: [operation, ...args], reply };
}
