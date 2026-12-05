/**
 * Running one grader in a fresh grader VM, serving its requests with a
 * {@link TestSession}.
 */
import type { TestResult } from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { type Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import { type Artifact, HostLostError, type Vm } from "../vm.ts";
import { JobExpiredError, type Leases } from "./leases.ts";
import type { GraderSource, JobSpec } from "./spec.ts";
import { HOST_LOST, TestSession } from "./test-session.ts";
import { vmOptions } from "./vm-options.ts";
import { describeFailure, stopVm } from "./vm-results.ts";

export type GradeOutcome = { kind: "ok" } | { kind: "error" | "infrastructure"; error: string };

export async function grade(
  leases: Leases,
  spec: JobSpec,
  grader: GraderSource,
  compiled: { artifact: Artifact },
  jobDeadline: Deadline,
  tests: TestResult[],
  log: string[],
): Promise<GradeOutcome> {
  if (jobDeadline.expired) return { kind: "error", error: "grading timed out" };

  let vm: Vm;
  try {
    vm = await leases.lease(vmOptions("grader", spec.limits));
  } catch (error) {
    if (error instanceof JobExpiredError) return { kind: "error", error: "grading timed out" };
    throw error;
  }
  const built = grader.artifact ?? (await buildGrader(vm, grader, jobDeadline));
  if (!(built instanceof Uint8Array)) {
    vm.dispose();
    return built;
  }
  const session = new TestSession({
    leases,
    spec,
    grader: grader.name,
    artifact: compiled.artifact,
    jobDeadline,
    tests,
  });
  try {
    const run = within(vm.runGrader(built, session, jobDeadline.remaining()), jobDeadline);
    void vm.exited.then((exit) => {
      if (exit.reason === "host_lost") session.loseHost(exit.detail);
    });
    const outcome = await Promise.race([run, session.graderTimedOut, session.hostLost]);
    const exited = stopVm(vm);
    await session.close(
      outcome === EXPIRED ? "Grading timed out." : "The grader did not end the test.",
    );
    log.push((await exited)?.output?.map(([, text]) => text).join("") ?? "");

    if (typeof outcome === "object" && !outcome.ok && outcome.failure.kind === "host_lost") {
      session.loseHost(outcome.failure.detail);
    }
    const lost = session.lost;
    if (lost !== undefined || outcome === HOST_LOST) {
      throw new HostLostError(lost ?? "the host process exited");
    }
    if (session.infrastructureError !== undefined) {
      return { kind: "infrastructure", error: session.infrastructureError };
    }
    if (typeof outcome === "string") return { kind: "error", error: outcome };
    if (outcome === EXPIRED) {
      return {
        kind: "error",
        error: `grading timed out after ${String(spec.limits.jobTimeoutMs)} ms`,
      };
    }
    if (!outcome.ok)
      return { kind: "error", error: `grader VM failed: ${describeFailure(outcome.failure)}` };
    if (!outcome.value.ok) return { kind: "error", error: truncate(outcome.value.error, MAX_TEXT) };
    return { kind: "ok" };
  } finally {
    vm.dispose();
    await session.close("The grader stopped before ending the test.");
  }
}

/**
 * Compiles the grader's included files in its job's grader VM, for graders
 * not compiled ahead (see `compileGraders`).
 */
async function buildGrader(
  vm: Vm,
  grader: GraderSource,
  jobDeadline: Deadline,
): Promise<Uint8Array | GradeOutcome> {
  const { fileName, source, include, compileOnly } = grader;
  const code = { fileName, source, include, compileOnly };
  const build = await within(vm.compileGrader(code, jobDeadline.remaining()), jobDeadline);
  if (build === EXPIRED) return { kind: "error", error: "grading timed out" };
  if (!build.ok) {
    if (build.failure.kind === "host_lost") {
      vm.dispose();
      throw new HostLostError(build.failure.detail ?? "the host process exited");
    }
    return { kind: "error", error: `grader VM failed: ${describeFailure(build.failure)}` };
  }
  if (!build.value.ok) {
    return {
      kind: "error",
      error: `compiling the grader failed: ${truncate(build.value.error, MAX_TEXT)}`,
    };
  }
  return build.value.artifact;
}
