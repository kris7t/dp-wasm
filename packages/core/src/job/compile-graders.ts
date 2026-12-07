/**
 * Compiling an assignment's graders once, before its jobs.
 */
import type { Limits } from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import type { VmProvider } from "../vm.ts";
import { Leases } from "./leases.ts";
import { checkBuild } from "./plan.ts";
import type { CompiledGrader, GraderSource } from "./spec.ts";
import { vmOptions } from "./vm-options.ts";
import { describeFailure, stopVm } from "./vm-results.ts";

/**
 * Compiles the included files of each grader, so that jobs only load them.
 * Each grader is compiled in a fresh grader VM within `graderCompileTimeoutMs`.
 * Rejects with why a grader doesn't compile: that is the assignment's
 * fault, not a submission's; or with a `TeardownError` if its VM couldn't
 * be torn down.
 */
export async function compileGraders(
  provider: VmProvider,
  runtime: string,
  graders: readonly GraderSource[],
  limits: Limits,
): Promise<CompiledGrader[]> {
  const compiled: CompiledGrader[] = [];
  for (const grader of graders) {
    const job = provider.forJob?.() ?? provider;
    const release = job === provider ? undefined : () => job.close();
    const leases = new Leases(job, runtime, release && { release });
    let failure: Error | undefined;
    try {
      compiled.push(await compileGrader(leases, grader, limits));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failure = new Error(`grader ${grader.name} does not compile: ${message}`, { cause: error });
    }
    // Its VM is torn down, and what it held released, before its artifact
    // is used: if that can't be confirmed, that matters more.
    const unreleased = await settled(leases.close());
    const error = unreleased ?? failure;
    if (error !== undefined) throw error;
  }
  return compiled;
}

/** Why `work` failed, if it did. */
function settled(work: Promise<void>): Promise<Error | undefined> {
  return work.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
}

async function compileGrader(
  leases: Leases,
  grader: GraderSource,
  limits: Limits,
): Promise<CompiledGrader> {
  const vm = await leases.lease(vmOptions("grader", limits));
  const deadline = new Deadline(limits.graderCompileTimeoutMs);
  try {
    const { fileName, source, include, compileOnly } = grader;
    const code = { fileName, source, include, compileOnly };
    const build = await within(vm.compileGrader(code, limits.graderCompileTimeoutMs), deadline);
    if (build === EXPIRED) {
      throw new Error(`timed out after ${String(limits.graderCompileTimeoutMs)} ms`);
    }
    if (!build.ok) throw new Error(`the grader VM failed: ${describeFailure(build.failure)}`);
    if (!build.value.ok) throw new Error(truncate(build.value.error, MAX_TEXT));
    const checked = checkBuild(build.value, grader.minScore, limits.graderArtifactBytes);
    if (!checked.ok) throw new Error(checked.problem);
    const { artifact } = build.value;
    return Object.freeze({ kind: "compiled", name: grader.name, artifact, plan: checked.plan });
  } finally {
    deadline.cancel();
    await stopVm(vm);
  }
}
