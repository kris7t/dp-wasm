/**
 * What a job grades: the submission, its limits and the graders to run.
 */
import { Isolation, Limits, MinScore } from "@dp-wasm/model";
import * as z from "zod";

import { Bytes } from "../grader.ts";
import type { GraderCode } from "../vm.ts";
import { checkBuild, type Plan } from "./plan.ts";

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

/**
 * A {@link CompiledGrader} as data, to store or send it to another realm:
 * its plan as the tests and minimum score it was checked with.
 */
export const CompiledGraderData = z.strictObject({
  kind: z.literal("compiled"),
  name: z.string(),
  artifact: Bytes,
  modules: z.array(Bytes).optional(),
  tests: z.array(z.unknown()),
  minScore: MinScore.optional(),
});
export type CompiledGraderData = z.infer<typeof CompiledGraderData>;

/** A compiled grader as data (see {@link compiledGrader}). */
export function compiledGraderData(grader: CompiledGrader): CompiledGraderData {
  const { name, artifact, modules, plan } = grader;
  return {
    kind: "compiled",
    name,
    artifact,
    ...(modules && { modules: [...modules] }),
    tests: [...plan.tests],
    ...(plan.minScore && { minScore: plan.minScore }),
  };
}

/**
 * A compiled grader from its data, checked again as `compileGraders` checked
 * it: its artifact against the limit on its size, and its plan. Throws if
 * either fails.
 */
export function compiledGrader(data: CompiledGraderData, artifactBytes: number): CompiledGrader {
  const checked = checkBuild(data, data.minScore, artifactBytes);
  if (!checked.ok) throw new Error(`grader ${data.name}: ${checked.problem}`);
  return Object.freeze({
    kind: "compiled",
    name: data.name,
    artifact: data.artifact,
    ...(data.modules && { modules: Object.freeze([...data.modules]) }),
    plan: checked.plan,
  });
}

export type Grader = GraderSource | CompiledGrader;

/** Everything needed to grade one submission, with its graders compiled ahead or not (or as data, e.g. {@link CompiledGraderData}). */
export interface JobSpec<G = Grader> {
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

/** A {@link JobSpec} whose graders `grader` validates, e.g. {@link CompiledGraderData}. */
export const JobSpec = <G extends z.ZodType>(grader: G) =>
  z.strictObject({
    submission: z.string(),
    source: z.string(),
    fileName: z.string(),
    maxBytes: z.int().positive(),
    runtime: z.string(),
    limits: Limits,
    isolation: Isolation,
    graders: z.array(grader),
  });
