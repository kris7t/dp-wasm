/**
 * What a job grades: the submission, its limits and the graders to run.
 */
import type { Isolation, Limits, MinScore } from "@dp-wasm/protocol";

import type { GraderCode } from "../vm.ts";
import type { Plan } from "./plan.ts";

/** A grader to compile: by each job, in a grader VM first, or ahead by `compileGraders`. */
export interface GraderSource extends GraderCode {
  kind: "source";
  name: string;
  /** What its tests must score together for it to pass (see `summarize`). */
  minScore?: MinScore | undefined;
}

/**
 * A grader compiled ahead by `compileGraders`: its artifact, and its plan,
 * which holds the minimum score it was checked with.
 */
export interface CompiledGrader {
  kind: "compiled";
  name: string;
  artifact: Uint8Array;
  plan: Plan;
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
