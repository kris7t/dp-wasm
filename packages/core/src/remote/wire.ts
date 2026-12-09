/**
 * Messages between a `RemoteVmProvider` and `serveVmProvider`.
 * The client validates everything it receives with these: the serving side
 * (e.g. a sandbox host process) is in the untrusted zone.
 */
import { Required } from "@dp-wasm/model";
import * as z from "zod";

import { MAX_TEXT } from "../bounds.ts";
import { Bytes } from "../grader.ts";

export const VmOptionsSchema = z.strictObject({
  role: z.enum(["student", "grader"]),
  memoryBytes: z.int().positive(),
  outputBytes: z.int().positive(),
  payloadBytes: z.int().positive(),
  artifactBytes: z.int().positive(),
});

export const VmParams = z.strictObject({ vmId: z.int().nonnegative() });
/** The asking side picks the VM's id (see `RemoteVmProvider.lease`). */
export const LeaseParams = VmParams.extend({ runtime: z.string(), options: VmOptionsSchema });
export const CompileParams = VmParams.extend({
  source: z.string(),
  fileName: z.string(),
  timeoutMs: z.int(),
  /** Send the compiled submission's bytes rather than keep them. */
  export: z.boolean().optional(),
});
/** A compiled submission, kept by the serving side. */
export const ArtifactRef = z.strictObject({
  artifactId: z.int().nonnegative(),
  byteLength: z.int().nonnegative(),
});
const LoadBudget = { timeoutMs: z.int(), executionBudgetMs: z.int().positive() };
/** Loads a compiled submission the serving side keeps, or one sent along. */
export const LoadParams = z.union([
  VmParams.extend({ artifactId: z.int().nonnegative(), ...LoadBudget }),
  VmParams.extend({ artifact: Bytes, ...LoadBudget }),
]);
export const CallParams = VmParams.extend({ payload: Bytes });
export const SourceFileSchema = z.strictObject({ fileName: z.string(), source: z.string() });
export const CompileGraderParams = VmParams.extend({
  code: SourceFileSchema.extend({
    include: z.array(SourceFileSchema),
    compileOnly: z.array(SourceFileSchema).optional(),
  }),
  timeoutMs: z.int(),
});
export const RunGraderParams = VmParams.extend({
  artifact: Bytes,
  test: z.int().nonnegative(),
  timeoutMs: z.int(),
});
export const RecycleParams = VmParams.extend({ reset: z.boolean(), timeoutMs: z.int() });
export const GraderRequestParams = VmParams.extend({ request: z.unknown() });

const Output = z.array(z.tuple([z.enum(["stdout", "stderr"]), z.string()]));

/** Which VM a message is about, whatever else it holds. */
export const VmRef = z.object({ vmId: z.int().nonnegative() });

/** A VM's end; its `detail` is cut to fit (see `serveVmProvider`). */
export const VmExitSchema = z.strictObject({
  reason: z.enum(["disposed", "crashed", "output_limit", "timeout", "host_lost", "unconfirmed"]),
  detail: z.string().max(MAX_TEXT).optional(),
  output: Output.optional(),
  studentVmMs: z.number().nonnegative().optional(),
});
export const ExitedEvent = VmParams.extend({ exit: VmExitSchema });

export const Failure = z.strictObject({
  ok: z.literal(false),
  failure: z.strictObject({
    kind: z.enum(["crashed", "output_limit", "protocol_error", "timeout"]),
    detail: z.string().max(10_000).optional(),
  }),
});
export const outcome = <T extends z.ZodType>(value: T) =>
  z.union([z.strictObject({ ok: z.literal(true), value }), Failure]);

export const Diagnostics = z.array(z.string());
export const CompileOutcomeSchema = outcome(
  z.union([
    z.strictObject({
      ok: z.literal(true),
      artifact: z.union([ArtifactRef, Bytes]),
      diagnostics: Diagnostics,
    }),
    z.strictObject({ ok: z.literal(false), diagnostics: Diagnostics }),
  ]),
);
// A JSON channel drops `value: undefined` (see Channel).
export const LoadOutcome = z.union([
  z
    .strictObject({ ok: z.literal(true), value: z.undefined().optional() })
    .transform(() => ({ ok: true as const, value: undefined })),
  Failure,
]);
export const CallTiming = { studentVmMs: z.number().nonnegative().optional() };
export const CallOutcome = z.union([
  z.strictObject({ ok: z.literal(true), value: Bytes, ...CallTiming }),
  Failure.extend(CallTiming),
]);
export const GraderRunOutcome = outcome(
  z.union([
    z.strictObject({ ok: z.literal(true) }),
    z.strictObject({ ok: z.literal(false), error: z.string() }),
  ]),
);
export const RecycleOutcome = outcome(
  z.strictObject({
    reusable: z.boolean(),
    output: Output.optional(),
    studentVmMs: z.number().nonnegative().optional(),
  }),
);
export const GraderBuildOutcome = outcome(
  z.union([
    z.strictObject({
      ok: z.literal(true),
      artifact: Bytes,
      tests: z.array(
        z.strictObject({
          name: z.string(),
          maxScore: z.number(),
          required: Required.optional(),
          timeoutMs: z.number().optional(),
          graderTimeoutMs: z.number().optional(),
        }),
      ),
    }),
    z.strictObject({ ok: z.literal(false), error: z.string() }),
  ]),
);
