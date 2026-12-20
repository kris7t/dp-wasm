/**
 * What a job grades: the submission, its limits and the graders to run.
 */
import { Isolation, Limits, type MinScore } from "@dp-wasm/model";
import * as z from "zod";

import { SourceFileSchema } from "../remote/wire.ts";
import type { GraderCode } from "../vm.ts";
import type { Plan } from "./plan.ts";

/** A grader to compile: by each job, in a grader VM first, or ahead by `compileGraders`. */
export interface GraderSource extends GraderCode {
  kind: "source";
  name: string;
  /**
   * What its tests must score together for it to pass (see `summarize`).
   * Unchecked: checked with the grader's plan (see `checkPlan`).
   */
  minScore?: z.input<typeof MinScore> | undefined;
}

/**
 * A grader compiled ahead by `compileGraders`: its artifact, and its plan,
 * which holds the minimum score it was checked with. Both were checked
 * once, when it was compiled, also against the limit on its size; jobs
 * don't check them again. Frozen, so that its plan stays the one checked
 * with its artifact.
 */
export interface CompiledGrader {
  readonly kind: "compiled";
  readonly name: string;
  /** Owned by the compiled grader: its bytes must not change. */
  readonly artifact: Uint8Array;
  /** Ordered runtime modules. Identical binaries can be shared across graders. */
  readonly modules?: readonly Uint8Array[] | undefined;
  readonly plan: Plan;
}

export const GraderSource = SourceFileSchema.extend({
  kind: z.literal("source"),
  name: z.string(),
  include: z.array(SourceFileSchema),
  compileOnly: z.array(SourceFileSchema).optional(),
  // Checked with the grader's plan, which reports it as the grader's error.
  minScore: z.custom<z.input<typeof MinScore>>().optional(),
}) satisfies z.ZodType<GraderSource>;

export type Grader = GraderSource | CompiledGrader;

/** Everything needed to grade one submission, with its graders compiled ahead or not. */
export interface JobSpec<G extends Grader = Grader> {
  /** Display name, e.g. the submission's file name or a student id. */
  submission: string;
  source: string;
  /** File name the submission is compiled as. */
  fileName: string;
  maxBytes: number;
  runtime: string;
  limits: Limits;
  isolation: Isolation;
  /** Run in order, each in grader VMs of its own (see `grade`). */
  graders: G[];
}

/** A {@link JobSpec} whose graders `grader` validates, e.g. {@link GraderSource}. */
export const JobSpec = <G extends Grader>(grader: z.ZodType<G>) =>
  z.strictObject({
    submission: z.string(),
    source: z.string(),
    fileName: z.string(),
    maxBytes: z.int().positive(),
    runtime: z.string(),
    limits: Limits,
    isolation: Isolation,
    graders: z.array(grader),
  }) satisfies z.ZodType<JobSpec<G>>;
