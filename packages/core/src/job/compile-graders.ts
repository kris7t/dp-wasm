/**
 * Compiling an assignment's graders once, before its jobs.
 */
import type { Limits } from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import type { VmProvider } from "../vm.ts";
import { buildProblem } from "./plan.ts";
import type { GraderSource } from "./spec.ts";
import { vmOptions } from "./vm-options.ts";
import { describeFailure, stopVm } from "./vm-results.ts";

/**
 * Compiles the included files of each grader, so that jobs only load them.
 * Each grader is compiled in a fresh grader VM within `graderCompileTimeoutMs`.
 * Rejects with why a grader doesn't compile: that is the assignment's
 * fault, not a submission's.
 */
export async function compileGraders(
  provider: VmProvider,
  runtime: string,
  graders: readonly GraderSource[],
  limits: Limits,
): Promise<GraderSource[]> {
  const compiled: GraderSource[] = [];
  for (const grader of graders) {
    const job = provider.forJob?.() ?? provider;
    try {
      const vm = await job.lease(runtime, vmOptions("grader", limits));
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
        const { artifact, tests } = build.value;
        const problem = buildProblem(build.value, grader.minScore, limits.graderArtifactBytes);
        if (problem !== null) throw new Error(problem);
        compiled.push({ ...grader, build: { artifact, tests } });
      } finally {
        deadline.cancel();
        await stopVm(vm);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`grader ${grader.name} does not compile: ${message}`, { cause: error });
    } finally {
      if (job !== provider) await job.close();
    }
  }
  return compiled;
}
