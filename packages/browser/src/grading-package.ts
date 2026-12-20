/**
 * Grading packages: an assignment's public graders, compiled ahead (by
 * `dp-grade --bundle`), with what a job needs besides the submission. A
 * static directory (see `files.ts`), whose files are the graders'
 * artifacts and runtime modules, each stored once however many graders
 * share it. Compile-only files, such as reference solutions, are never in
 * it: they are not part of a compiled grader.
 */
import type { CompiledGraderData } from "@dp-wasm/core";
import { Isolation, Limits, MinScore } from "@dp-wasm/model";
import * as z from "zod";

import { fetched, fetchFile, FileRef, RuntimeRef } from "./files.ts";

export const GRADING_PACKAGE_FORMAT = "dp-wasm-grading-package/1";

export const GradingPackageManifest = z.strictObject({
  format: z.literal(GRADING_PACKAGE_FORMAT),
  /** The runtime that compiled the graders, which must also run them. */
  runtime: RuntimeRef,
  submission: z.strictObject({ fileName: z.string().min(1), maxBytes: z.int().positive() }),
  limits: Limits,
  isolation: Isolation,
  graders: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        artifact: FileRef,
        modules: z.array(FileRef).optional(),
        /** Its plan: checked again when it is loaded (see `compiledGrader`). */
        tests: z.array(z.unknown()),
        minScore: MinScore.optional(),
      }),
    )
    .min(1),
});
export type GradingPackageManifest = z.infer<typeof GradingPackageManifest>;

/** A grading package, loaded. */
export interface GradingPackage {
  readonly runtime: RuntimeRef;
  readonly submission: { readonly fileName: string; readonly maxBytes: number };
  readonly limits: Limits;
  readonly isolation: Isolation;
  readonly graders: readonly CompiledGraderData[];
}

/** Fetches the grading package whose manifest is at `url`, and its files. */
export async function loadGradingPackage(url: URL): Promise<GradingPackage> {
  const manifest = GradingPackageManifest.parse(await (await fetched(url)).json());
  // Each file once, however many graders share it.
  const files = new Map<string, Promise<Uint8Array>>();
  const file = (ref: FileRef) => {
    let bytes = files.get(ref.url);
    if (bytes === undefined) {
      bytes = fetchFile(url, ref).then((buffer) => new Uint8Array(buffer));
      files.set(ref.url, bytes);
    }
    return bytes;
  };
  const graders = await Promise.all(
    manifest.graders.map(
      async ({ name, artifact, modules, tests, minScore }): Promise<CompiledGraderData> => ({
        kind: "compiled",
        name,
        artifact: await file(artifact),
        ...(modules && { modules: await Promise.all(modules.map(file)) }),
        tests,
        ...(minScore && { minScore }),
      }),
    ),
  );
  const { runtime, submission, limits, isolation } = manifest;
  return { runtime, submission, limits, isolation, graders };
}
