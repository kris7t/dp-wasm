/**
 * Running one grader: each test of its plan, serving its requests with a
 * {@link TestSession}, in grader VMs that its tests share as the job's
 * isolation mode allows.
 */
import type { TestResult } from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import {
  type Artifact,
  HOST_EXITED,
  HostLostError,
  type PlannedTest,
  TeardownError,
  type Vm,
  type VmOutputChunk,
} from "../vm.ts";
import { JobExpiredError, type Leases } from "./leases.ts";
import { checkBuild, type Plan } from "./plan.ts";
import type { Grader, GraderSource, JobSpec } from "./spec.ts";
import { type GraderEnd, recordUnrunTests, TestSession } from "./test-session.ts";
import { vmOptions } from "./vm-options.ts";
import { VmPool } from "./vm-pool.ts";
import { describeFailure, stopVm } from "./vm-results.ts";

/** `error`: the grader doesn't compile. */
export type GradeOutcome = { kind: "ok" } | { kind: "error" | "infrastructure"; error: string };

/** A compiled grader, ahead or by the job. */
interface Build {
  artifact: Uint8Array;
  plan: Plan;
}

/** Why a planned test wasn't run; the job's error tells why grading stopped. */
export const GRADING_STOPPED = "Grading stopped before this test.";

/**
 * Runs the grader's tests in order and records each: a test whose grader
 * fails or times out is recorded as such, and the next one still runs. A
 * grader compiled here adds its plan to `plans`.
 */
export async function grade(
  leases: Leases,
  spec: JobSpec,
  grader: Grader,
  compiled: { artifact: Artifact },
  students: VmPool,
  jobDeadline: Deadline,
  tests: TestResult[],
  log: string[],
  plans: Map<string, Plan>,
): Promise<GradeOutcome> {
  const build =
    grader.kind === "compiled" ? grader : await buildGrader(leases, spec, grader, jobDeadline);
  if (!("artifact" in build)) return build;
  plans.set(grader.name, build.plan);
  const vms = new GraderVms(
    new VmPool({
      leases,
      vmOptions: vmOptions("grader", spec.limits),
      mode: spec.isolation.grader,
      recycleTimeoutMs: spec.limits.loadTimeoutMs,
      jobDeadline,
    }),
    log,
  );
  try {
    for (const [index, planned] of build.plan.tests.entries()) {
      const session = new TestSession({
        students,
        spec,
        grader: grader.name,
        planned,
        index,
        artifact: compiled.artifact,
        jobDeadline,
        tests,
      });
      const outcome = await gradeTest(vms, spec, build, index, planned, session, jobDeadline);
      if (outcome.kind !== "ok") return outcome;
    }
    return { kind: "ok" };
  } finally {
    // The run may stop early, e.g. when a host process is lost.
    recordUnrunTests(tests, grader.name, build.plan.tests, GRADING_STOPPED);
    // A teardown that failed fails the job, however it went.
    await vms.close();
  }
}

/**
 * The grader VMs of one grader's tests (see {@link VmPool}); reusing one
 * saves booting a VM per test. What they write goes to the job's log after
 * each test.
 */
class GraderVms {
  readonly #pool: VmPool;
  readonly #log: string[];

  constructor(pool: VmPool, log: string[]) {
    this.#pool = pool;
    this.#log = log;
  }

  take(): Promise<{ vm: Vm; reused: boolean }> {
    return this.#pool.take();
  }

  /**
   * Ends `vm`'s test (see {@link VmPool.release}), and logs its output.
   * Throws {@link HostLostError} if its host process was lost, and
   * {@link TeardownError} if it couldn't be torn down.
   */
  async release(vm: Vm, clean: boolean): Promise<void> {
    const released = await this.#pool.release(vm, clean);
    this.#write(released.output);
    if (released.lost !== undefined) throw new HostLostError({ grader: released.lost });
    if (released.remains !== undefined) throw new TeardownError(released.remains);
  }

  /**
   * Stops the VMs (see {@link VmPool.close}), and logs what the kept one
   * wrote. Throws {@link TeardownError} if it couldn't be torn down.
   */
  async close(): Promise<void> {
    const released = await this.#pool.close();
    this.#write(released?.output ?? []);
    if (released?.remains !== undefined) throw new TeardownError(released.remains);
  }

  #write(output: VmOutputChunk[]): void {
    this.#log.push(output.map(([, text]) => text).join(""));
  }
}

async function gradeTest(
  vms: GraderVms,
  spec: JobSpec,
  build: Build,
  index: number,
  planned: PlannedTest,
  session: TestSession,
  jobDeadline: Deadline,
): Promise<GradeOutcome> {
  for (;;) {
    if (jobDeadline.expired) {
      await session.close("Grading timed out.");
      return { kind: "ok" };
    }
    let vm: Vm;
    let reused: boolean;
    try {
      ({ vm, reused } = await vms.take());
    } catch (error) {
      if (error instanceof JobExpiredError) {
        await session.close("Grading timed out.");
        return { kind: "ok" };
      }
      // Recorded all the same, in case the job can't be graded again.
      if (error instanceof HostLostError) {
        session.loseHosts(error.losses);
        await session.conclude({ kind: "host_lost" });
      } else {
        await session.close("No grader VM was available.");
      }
      throw error;
    }

    // The test's grader deadline runs from beginTest; this one also covers
    // loading the grader before it.
    const graderTimeoutMs = planned.graderTimeoutMs ?? spec.limits.graderTimeoutMs;
    const testDeadline = new Deadline(graderTimeoutMs + spec.limits.loadTimeoutMs);
    let kept = false;
    let retry = false;
    try {
      const unsubscribe = onHostLost(vm, session);
      const end = await runGrader(vm, build, index, session, jobDeadline, testDeadline);
      unsubscribe();

      // The VM of the previous test stopped since (e.g. its output exceeded
      // the limit just then): the test gets a fresh one.
      if (reused && !session.begun && end.kind === "vm_failed") {
        retry = true;
        await vms.release(vm, false);
        continue;
      }

      const keep = session.keepsGraderVm(end);
      // Stopped before the test is closed, so that a grader that timed out
      // can't send more requests. Both settle before either's failure is
      // thrown: the test is recorded, and the VM stopped, whatever happens.
      const [concluded, stopped] = await Promise.allSettled([
        session.conclude(end),
        keep ? undefined : vms.release(vm, false),
      ]);
      if (stopped.status === "rejected") throw stopped.reason;
      if (concluded.status === "rejected") throw concluded.reason;
      const conclusion = concluded.value;

      switch (conclusion.kind) {
        case "host_lost":
          throw new HostLostError(conclusion.losses);
        case "infrastructure":
          return { kind: "infrastructure", error: conclusion.detail };
        case "recorded":
          break;
      }
      if (keep) {
        // Kept for the next test, if it can be.
        kept = true;
        await vms.release(vm, true);
      }
      return { kind: "ok" };
    } finally {
      testDeadline.cancel();
      if (!kept) vm.dispose();
      if (!retry) await session.close("The grader stopped before ending the test.");
    }
  }
}

async function runGrader(
  vm: Vm,
  build: Build,
  index: number,
  session: TestSession,
  jobDeadline: Deadline,
  testDeadline: Deadline,
): Promise<GraderEnd> {
  const outcome = await Promise.race([
    within(
      vm.runGrader(build.artifact, index, session, jobDeadline.remaining()),
      jobDeadline,
      testDeadline,
    ),
    session.graderTimedOut.then(() => ({ kind: "grader_timed_out" }) as const),
    session.hostLost.then(() => ({ kind: "host_lost" }) as const),
  ]);
  if (outcome === EXPIRED) return { kind: "expired" };
  if ("kind" in outcome) return outcome;
  if (!outcome.ok) {
    const { failure } = outcome;
    if (failure.kind !== "host_lost") return { kind: "vm_failed", failure };
    session.loseHosts({ grader: failure.detail ?? HOST_EXITED });
    return { kind: "host_lost" };
  }
  if (!outcome.value.ok) return { kind: "grader_failed", error: outcome.value.error };
  return { kind: "returned" };
}

/** Reports the loss of `vm`'s host process to `session`, until unsubscribed. */
function onHostLost(vm: Vm, session: TestSession): () => void {
  let subscribed = true;
  void vm.exited.then(
    (exit) => {
      if (subscribed && exit.reason === "host_lost") {
        session.loseHosts({ grader: exit.detail ?? HOST_EXITED });
      }
    },
    // Reported once the VM is released.
    () => undefined,
  );
  return () => {
    subscribed = false;
  };
}

/**
 * Compiles the grader in a grader VM, for graders not compiled ahead (see
 * `compileGraders`).
 */
async function buildGrader(
  leases: Leases,
  spec: JobSpec,
  grader: GraderSource,
  jobDeadline: Deadline,
): Promise<Build | GradeOutcome> {
  let vm: Vm;
  try {
    vm = await leases.lease(vmOptions("grader", spec.limits));
  } catch (error) {
    if (error instanceof JobExpiredError) return { kind: "error", error: "grading timed out" };
    throw error;
  }
  try {
    const { fileName, source, include, compileOnly } = grader;
    const code = { fileName, source, include, compileOnly };
    const build = await within(vm.compileGrader(code, jobDeadline.remaining()), jobDeadline);
    if (build === EXPIRED) return { kind: "error", error: "grading timed out" };
    if (!build.ok) {
      if (build.failure.kind === "host_lost") {
        throw new HostLostError({ grader: build.failure.detail ?? HOST_EXITED });
      }
      return { kind: "error", error: `grader VM failed: ${describeFailure(build.failure)}` };
    }
    if (!build.value.ok) {
      return {
        kind: "error",
        error: `compiling the grader failed: ${truncate(build.value.error, MAX_TEXT)}`,
      };
    }
    const checked = checkBuild(build.value, grader.minScore, spec.limits.graderArtifactBytes);
    if (!checked.ok) {
      return { kind: "error", error: `compiling the grader failed: ${checked.problem}` };
    }
    return { artifact: build.value.artifact, plan: checked.plan };
  } finally {
    await stopVm(vm);
  }
}
