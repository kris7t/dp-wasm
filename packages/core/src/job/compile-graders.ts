/**
 * Compiling an assignment's graders once, before its jobs.
 */
import type { Limits } from "@dp-wasm/model";

import { MAX_TEXT } from "../bounds.ts";
import { type Clock, Deadline, systemClock, EXPIRED, truncate, within } from "../deadline.ts";
import { HostLostError, TeardownError, type VmProvider } from "../vm.ts";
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
  clock: Clock = systemClock,
): Promise<CompiledGrader[]> {
  const compiled: CompiledGrader[] = [];
  // Expansion can depend on the importing grader's build environment.
  // Share by compiled content, never by source path alone.
  const binaries = new Map<number, Uint8Array[]>();
  function share(bytes: Uint8Array) {
    const bucket = binaries.get(bytes.length) ?? [];
    const existing = bucket.find((other) => bytes.every((b, i) => b === other[i]));
    if (existing) return existing;
    bucket.push(bytes);
    binaries.set(bytes.length, bucket);
    return bytes;
  }
  for (const grader of graders) {
    const job = provider.forJob?.() ?? provider;
    const release = job === provider ? undefined : () => job.close();
    const leases = new Leases(job, runtime, release && { release });
    let failure: Error | undefined;
    try {
      compiled.push(await compileGrader(leases, grader, limits, clock, share));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failure = new Error(`grader ${grader.name} does not compile: ${message}`, { cause: error });
    }
    // Its VM is torn down, and what it held released, before its artifact
    // is used: if that can't be confirmed, or its host was lost, that
    // matters more.
    const cleanup = await leases.close();
    if (cleanup.kind === "failed") throw new TeardownError(cleanup.detail);
    if (cleanup.kind === "lost") throw new HostLostError(cleanup.losses);
    if (failure !== undefined) throw failure;
  }
  return compiled;
}

async function compileGrader(
  leases: Leases,
  grader: GraderSource,
  limits: Limits,
  clock: Clock,
  share: (bytes: Uint8Array) => Uint8Array,
): Promise<CompiledGrader> {
  const vm = await leases.lease(vmOptions("grader", limits)).vm;
  const deadline = new Deadline(limits.graderCompileTimeoutMs, undefined, clock);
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
    const { artifact, modules } = build.value;
    return Object.freeze({
      kind: "compiled",
      name: grader.name,
      artifact,
      ...(modules && { modules: Object.freeze(modules.map(share)) }),
      plan: checked.plan,
    });
  } finally {
    deadline.cancel();
    await stopVm(vm);
  }
}
