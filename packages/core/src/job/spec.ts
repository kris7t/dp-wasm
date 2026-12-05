/**
 * What a job grades: the submission, its limits and the graders to run.
 */
import type { Limits } from "@dp-wasm/protocol";

import type { GraderCode } from "../vm.ts";

export interface GraderSource extends GraderCode {
  name: string;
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
  /** Run in order, each in a fresh grader VM. */
  graders: GraderSource[];
}
