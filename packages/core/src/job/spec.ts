/**
 * What a job grades: the submission, its limits and the graders to run.
 */
import type { Isolation, Limits, MinScore } from "@dp-wasm/protocol";

import type { GraderCode, PlannedTest } from "../vm.ts";

export interface GraderSource extends GraderCode {
  name: string;
  /**
   * The grader, compiled ahead by `compileGraders`, and its tests. Without
   * it, each job compiles it in a grader VM first.
   */
  build?: { artifact: Uint8Array; tests: PlannedTest[] } | undefined;
  /** What its tests must score together for it to pass (see `summarize`). */
  minScore?: MinScore | undefined;
}

/** Everything needed to grade one submission. */
export interface JobSpec {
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
  graders: GraderSource[];
}
