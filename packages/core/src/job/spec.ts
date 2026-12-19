/**
 * What a job grades: the submission, its limits and the graders to run.
 */
import type { Isolation, Limits, MinScore } from "@dp-wasm/model";
import type * as z from "zod";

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
