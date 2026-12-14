/** Grade several submissions in the same pool while jobs lose and release their turns. */
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";

import { type Channel, runJob, vmOptions, type VmProvider, type VmRole } from "@dp-wasm/core";
import { DEFAULT_ISOLATION, DEFAULT_LIMITS, type JobResult } from "@dp-wasm/model";
import { bytes, FakeRuntime, type FakeTest, str } from "../../core/test/fake-runtime.ts";
import { simulate, type SimulationClock } from "../../core/test/simulation.ts";
import { type SandboxScenario, serveRuntime, simulatedPool } from "./simulated-pool.ts";

interface Submission {
  name: string;
  points: number;
  delay: number;
  /** The host lost in each attempt, if any. */
  losses: readonly VmRole[];
}

const active: Submission = { name: "active", points: 1, delay: 20, losses: [] };
const queued: Submission = { name: "queued", points: 2, delay: 2, losses: [] };

function fixture(clock: SimulationClock, submissions: Submission[], script: SandboxScenario = {}) {
  const hosts = new Map<FakeRuntime, Channel>();
  const attempts = new Map<string, number>();

  function testFor({ name, points, delay, losses }: Submission, server: Channel): FakeTest {
    return {
      name: "check",
      maxScore: points,
      required: true,
      async run(host) {
        const index = attempts.get(name) ?? 0;
        attempts.set(name, index + 1);
        const started = await host.beginTest({
          type: "beginTest",
          name: "check",
          required: true,
          maxScore: points,
        });
        assert.ok(started.ok);
        const { testId } = started;
        await host.call({ type: "call", testId, payload: bytes(`delay:${String(delay)}`) });
        const marker = `${name}-${String(index)}`;
        const reply = await host.call({
          type: "call",
          testId,
          payload: bytes(`print:${marker}`),
        });
        assert.ok(reply.outcome === "ok");
        const loaded = str(reply.payload);
        // Disconnect only after the student has produced output. Find its
        // process by the loaded artifact, independently of spawn order.
        const loss = losses[index];
        if (loss === "student") {
          const student = [...hosts].find(([r]) =>
            r.vms.some((vm) => vm.alive && vm.loaded === name),
          );
          assert.ok(student);
          student[1].close();
          return;
        }
        if (loss === "grader") {
          server.close();
          return;
        }
        await host.endTest({
          type: "endTest",
          testId,
          feedback: loaded,
          outcome: { kind: loaded === `loaded=${name}` ? "pass" : "fail" },
        });
      },
    };
  }

  const { pool, events } = simulatedPool(clock, script, 3, (_pid, _events, options) => {
    const runtime = new FakeRuntime(clock);
    const { client, server } = serveRuntime(runtime, options);
    hosts.set(runtime, server);
    for (const submission of submissions) {
      runtime.graders.set(submission.name, [testFor(submission, server)]);
    }
    return client;
  });

  function grade({ name }: Submission) {
    return runJob(
      pool,
      {
        runtime: "fake",
        source: name,
        submission: name,
        fileName: "s",
        maxBytes: 100,
        limits: DEFAULT_LIMITS,
        isolation: DEFAULT_ISOLATION,
        graders: [{ kind: "source", name: "g", source: name, fileName: "g", include: [] }],
      },
      clock,
    );
  }

  async function finish() {
    assert.equal(clock.pendingTimers, 0);
    for (const runtime of hosts.keys()) assert.ok(runtime.vms.every((vm) => vm.torndown));
    for (const event of ["kill", "exit", "removed", "release"]) {
      assert.equal(events.filter((e) => e === event).length, hosts.size, event);
    }
    await pool.close();
  }
  return { pool, grade, attempts, events, finish };
}

function checkGrade(
  { name, points, delay, losses }: Submission,
  result: JobResult,
  attempts: ReadonlyMap<string, number>,
) {
  assert.equal(result.submission, name);
  const [first, second] = losses;
  const finalAttempt = first === undefined ? 0 : 1;
  assert.equal(attempts.get(name), finalAttempt + 1);
  assert.equal(result.tests.length, 1);
  const [test] = result.tests;
  assert.ok(test);
  assert.equal(result.maxScore, points);
  assert.equal(result.studentVmMs, delay);
  // Only the final attempt contributes. If its student host was lost,
  // there was no exit report to supply its output.
  assert.equal(test.stdout, second === "student" ? undefined : `${name}-${String(finalAttempt)}`);
  if (first) assert.match(result.retried ?? "", hostPattern(first));
  else assert.equal(result.retried, undefined);
  if (second) {
    assert.equal(test.status, "error");
    assert.equal(test.feedback, undefined);
    assert.equal(result.status, "infrastructure_error");
    assert.equal(result.verdict.kind, "error");
    assert.match(result.error ?? "", hostPattern(second));
    assert.equal(result.score, 0);
  } else {
    assert.equal(result.status, "graded");
    assert.equal(result.verdict.kind, "passed");
    assert.equal(result.score, points);
    assert.equal(test.feedback, `loaded=${name}`);
  }
}

function hostPattern(role: VmRole) {
  return role === "student" ? /sandbox host/ : /grader host/;
}

/** Closing a waiting job cancels its turn. If it got a VM, closing must stop it. */
async function cancel(job: VmProvider, clock: SimulationClock, at: number) {
  const lease = job
    .lease("fake", vmOptions("student", DEFAULT_LIMITS), {
      signal: new AbortController().signal,
      adopt: (vm) => vm,
    })
    .then(
      (vm) => vm.exited,
      (error: unknown) => {
        assert.match(String(error), /closed/);
        return undefined;
      },
    );
  await new Promise<void>((resolve) => {
    clock.after(at, resolve);
  });
  await job.close();
  const exit = await lease;
  if (exit) assert.equal(exit.reason, "disposed");
  return exit !== undefined;
}

async function checkConcurrent(
  clock: SimulationClock,
  baseline: JobResult,
  left: Submission,
  right: Submission,
  cancelOffset: number,
) {
  const { pool, grade, attempts, events, finish } = fixture(clock, [active, left, right, queued]);
  // The first loss frees a slot after process exit (1 ms) and cgroup
  // removal (2 ms). At that instant either callback can run first.
  const handoff = Math.min(left.delay, right.delay) + 3;
  const [neighbor, a, b, admitted, last] = await Promise.all([
    grade(active),
    grade(left),
    grade(right),
    cancel(pool.forJob(), clock, handoff + cancelOffset),
    grade(queued),
  ]);
  assert.equal(pool.failed.aborted, false);
  assert.deepEqual(neighbor, baseline);
  checkGrade(left, a, attempts);
  checkGrade(right, b, attempts);
  checkGrade(queued, last, attempts);
  if (cancelOffset !== 0) assert.equal(admitted, cancelOffset > 0);
  // Every attempt has its own job cgroup, including the two retries.
  let running = 0;
  for (const event of events) {
    if (event === "job created") running++;
    if (event === "job removed") running--;
    assert.ok(running >= 0 && running <= 3);
  }
  assert.equal(running, 0);
  assert.equal(events.filter((e) => e === "job removed").length, admitted ? 7 : 6);
  await finish();
}

void it("isolates concurrent host losses, retries and a cancelled job at handoff", async () => {
  const baseline = await simulate(1, async (clock) => {
    const { grade, attempts, finish } = fixture(clock, [active]);
    const result = await grade(active);
    checkGrade(active, result, attempts);
    await finish();
    return result;
  });
  const loss = fc.constantFrom("student", "grader");
  const disturbance = fc.record({
    delay: fc.integer({ min: 1, max: 6 }),
    losses: fc.array(loss, { minLength: 1, maxLength: 2 }),
  });
  await fc.assert(
    fc.asyncProperty(
      disturbance,
      disturbance,
      fc.integer({ min: -3, max: 3 }),
      fc.nat(),
      async (left, right, cancelOffset, seed) => {
        await simulate(seed, (clock) =>
          checkConcurrent(
            clock,
            baseline,
            { name: "left", points: 3, ...left },
            { name: "right", points: 4, ...right },
            cancelOffset,
          ),
        );
      },
    ),
  );
});

void it("rejects unpublished grades and pending work if a lost host's job cannot be cleaned up", async () => {
  await simulate(1, async (clock) => {
    // All tests finish before the first job's cgroup removal at 4 ms.
    // Two passing grades are still waiting for their own teardown.
    const lost: Submission = { name: "lost", points: 3, delay: 1, losses: ["student"] };
    const first = { ...active, delay: 2 };
    const second = { ...active, name: "second", delay: 3 };
    const script = { jobRemovalFails: true };
    const jobs = [lost, first, second, queued];
    const { pool, grade, attempts, events, finish } = fixture(clock, jobs, script);
    pool.failed.addEventListener("abort", () => {
      script.jobRemovalFails = false;
    });
    const results = await Promise.all(jobs.map(grade));
    assert.ok(pool.failed.aborted);
    for (const result of results) {
      assert.equal(result.status, "infrastructure_error");
      assert.equal(result.verdict.kind, "error");
      assert.equal(result.retried, undefined);
    }
    assert.deepEqual(
      results.map((result) => result.tests[0]?.status),
      ["error", "passed", "passed", undefined],
    );
    assert.equal(attempts.has(queued.name), false);
    assert.equal(events.filter((e) => e === "job created").length, 3);
    assert.equal(events.filter((e) => e === "job remains").length, 1);
    await finish();
  });
});
