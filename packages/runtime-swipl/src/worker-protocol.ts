import {
  Bytes,
  LanguageRequest,
  ReportedTest,
  SourceFileSchema,
  VmOptionsSchema,
} from "@dp-wasm/core";
import { CompileDiagnostic, Timeout } from "@dp-wasm/model";
import * as z from "zod";

export const WorkerBoot = z.strictObject({
  options: VmOptionsSchema,
  assets: z.strictObject({
    wasm: Bytes,
    data: Bytes,
    runtime: Bytes,
    /**
     * Makes this the editor's language VM, whose `runtime` is `language.qlf`,
     * with `manual.qlf` if it was built.
     */
    language: z.strictObject({ manual: Bytes.nullable() }).optional(),
  }),
});
export type SwiplWorkerAssets = z.infer<typeof WorkerBoot>["assets"];

export const GraderCode = SourceFileSchema.extend({
  compileOnly: z.array(SourceFileSchema).optional(),
  include: z.array(SourceFileSchema),
});
export const GraderFiles = z.strictObject({ artifact: Bytes, modules: z.array(Bytes) });
export type GraderFiles = z.infer<typeof GraderFiles>;
export const RunCase = GraderFiles.extend({ test: z.int().nonnegative() });

export const LanguageParams = z.strictObject({
  request: LanguageRequest,
  /**
   * Of a check: shared memory that isn't 0 once it is cancelled, as the worker
   * reads no messages during one.
   */
  cancelled: z.custom<Int32Array>((value) => value instanceof Int32Array).optional(),
});

export const LanguageReplySchema = z.union([
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]);

export const Status = z.union([
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]);
const Diagnostics = z.array(CompileDiagnostic);
export const ARTIFACT_LIMIT: CompileDiagnostic = {
  severity: "error",
  message: "The compiled submission exceeds the artifact limit.",
};
export const CompileResult = z.union([
  z.strictObject({ ok: z.literal(true), artifact: Bytes, diagnostics: Diagnostics }),
  z.strictObject({ ok: z.literal(false), diagnostics: Diagnostics }),
]);
export const GraderBuild = z.union([
  GraderFiles.extend({ ok: z.literal(true), tests: z.array(ReportedTest) }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]);
export const GraderValidation = z.union([
  z.strictObject({ ok: z.literal(true), tests: z.array(ReportedTest) }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]);
export const OutputChunk = z.tuple([z.enum(["stdout", "stderr"]), z.string()]);

export const StudentCompile = z.union([
  z.tuple([z.literal("ok"), z.string().min(1), Diagnostics]),
  z.tuple([z.literal("error"), Diagnostics]),
]);
export const StudentLoad = z.union([
  z.tuple([z.literal("ok")]),
  z.tuple([z.literal("error"), z.string()]),
]);

const Test = z
  .strictObject({
    name: z.string(),
    max_score: z.number(),
    required: z.union([z.literal(true), z.number()]).optional(),
    timeout: Timeout.optional(),
    grader_timeout: Timeout.optional(),
  })
  .transform((test) =>
    ReportedTest.parse({
      name: test.name,
      maxScore: test.max_score,
      ...(test.required === undefined ? {} : { required: test.required }),
      ...(test.timeout === undefined ? {} : { timeoutMs: test.timeout }),
      ...(test.grader_timeout === undefined ? {} : { graderTimeoutMs: test.grader_timeout }),
    }),
  );
export const Build = z.union([
  z.tuple([z.literal("ok"), z.array(Test)]),
  z.tuple([z.literal("error"), z.string()]),
]);
