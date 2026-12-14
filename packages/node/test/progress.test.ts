/** A live process can answer every heartbeat and still stop making progress. */
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import * as z from "zod";

import { compileGraders, runJob, type GraderSource } from "@dp-wasm/core";
import { DEFAULT_LIMITS, type Limits } from "@dp-wasm/model";
import { bytes, FakeRuntime, type GraderScript } from "../../core/test/fake-runtime.ts";
import { simulate, type SimulationClock } from "../../core/test/simulation.ts";
import { VM_STOP_MS } from "../src/hosted-vm.ts";
import {
  assertJobResult,
  filterRequests,
  LEASE_TIMEOUT_MS,
  serveRuntime,
  simulatedPool,
} from "./simulated-pool.ts";

const Pong = z.object({ t: z.literal("res"), ok: z.literal(true), result: z.literal("pong") });

function grader(count: number): GraderScript {
  return Array.from({ length: count }, (_, i) => ({
    name: String(i),
    async run(host, index) {
      const started = await host.beginTest({ type: "beginTest", index });
      assert.ok(started.ok);
      const { testId } = started;
      const reply = await host.call({ type: "call", testId, payload: bytes("echo:x") });
      await host.endTest({
        type: "endTest",
        testId,
        outcome: { kind: reply.outcome === "ok" ? "pass" : "fail" },
      });
    },
  }));
}

// In simulatedPool process exit takes 1 ms and cgroup removal another 2.
// Both hosts of an attempt stop concurrently.
const teardownMs = 3;
const graders: GraderSource[] = [
  { kind: "source", name: "g", source: "g", fileName: "g", include: [] },
];
const limits = {
  ...DEFAULT_LIMITS,
  compileTimeoutMs: 6500,
  loadTimeoutMs: 6000,
  graderTimeoutMs: 12000,
  graderCompileTimeoutMs: 8000,
  jobTimeoutMs: 30000,
  testTimeoutMs: 100,
};

function stalledPool(
  clock: SimulationClock,
  target: string,
  count: number,
  ignoreDispose: boolean,
) {
  let ignored = 0;
  let pongs = 0;
  const { pool, events } = simulatedPool(clock, {}, 1, (_pid, _events, options) => {
    const runtime = new FakeRuntime(clock);
    runtime.graders.set("g", grader(count + 1));
    const { client } = serveRuntime(runtime, options);
    let stalled = false;
    const channel = filterRequests(client, (role, method) => {
      if (ignored < count && target === `${role}.${method}`) {
        ignored++;
        stalled = true;
        return false;
      }
      return !(stalled && ignoreDispose && method === "dispose");
    });
    return {
      ...channel,
      onMessage(receive) {
        client.onMessage((message) => {
          if (stalled && Pong.safeParse(message).success) pongs++;
          receive(message);
        });
      },
    };
  });

  async function finish() {
    const elapsed = clock.now();
    assert.equal(ignored, count);
    assert.ok(pongs > 0);
    assert.equal(pool.failed.aborted, false);
    assert.equal(clock.pendingTimers, 0);
    const occurrences = (event: string) => events.filter((e) => e === event).length;
    for (const event of ["kill", "exit", "removed", "release"]) {
      assert.equal(occurrences(event), occurrences("spawn"), event);
    }
    const attempts = occurrences("job removed");
    await pool.close();
    return { elapsed, attempts };
  }
  return { pool, finish };
}

void it("bounds ahead-of-time compilation by the grader compile deadline", async () => {
  await simulate(1, async (clock) => {
    const { pool, finish } = stalledPool(clock, "grader.compileGrader", 1, false);
    await assert.rejects(compileGraders(pool, "fake", graders, limits, clock), /timed out/);
    const { elapsed, attempts } = await finish();
    assert.equal(attempts, 1);
    assert.equal(elapsed, limits.graderCompileTimeoutMs + teardownMs);
  });
});

function stall(
  target: string,
  { seed = 1, count = 1, ignoreDispose = false, budgets = limits } = {},
) {
  return simulate(seed, async (clock) => {
    const { pool, finish } = stalledPool(clock, target, count, ignoreDispose);
    const result = await runJob(
      pool,
      {
        runtime: "fake",
        source: "s",
        submission: "s",
        fileName: "s",
        maxBytes: 100,
        limits: budgets,
        isolation: { student: "reset", grader: "reset" },
        graders,
      },
      clock,
    );
    const statuses = result.tests.map((test) => test.status);
    assertJobResult(result);
    const { elapsed, attempts } = await finish();
    return { result, statuses, elapsed, attempts };
  });
}

void it("releases grader request slots after repeated unanswered student calls", async () => {
  const count = 16;
  const budgets = { ...limits, graderTimeoutMs: 400, loadTimeoutMs: 200 };
  const { result, statuses, attempts, elapsed } = await stall("student.call", { count, budgets });
  assert.equal(result.retried, undefined);
  assert.equal(attempts, 1);
  assert.deepEqual(statuses, [...Array<string>(count).fill("grader_timeout"), "passed"]);
  assert.equal(elapsed, count * budgets.graderTimeoutMs + teardownMs);
});

// The runtime enforces the student execution budget. If the entire host
// stops answering calls, the coordinator still enforces the grader deadline.
function operations(b: Limits) {
  return [
    ["student.compile", b.compileTimeoutMs, "compile_error", []],
    ["grader.compileGrader", b.jobTimeoutMs, "grader_error", []],
    ["student.load", b.loadTimeoutMs, "graded", ["timeout", "passed"]],
    ["student.call", b.graderTimeoutMs, "graded", ["grader_timeout", "passed"]],
    ["grader.runGrader", b.loadTimeoutMs + b.graderTimeoutMs, "graded", ["error", "passed"]],
    ["student.recycle", b.loadTimeoutMs, "graded", ["passed", "passed"]],
    ["grader.recycle", b.loadTimeoutMs, "graded", ["passed", "passed"]],
  ] as const;
}

for (const [target, deadline, status, tests] of operations(limits)) {
  void it(`enforces the deadline for ${target} despite successful heartbeats`, async () => {
    const { result, statuses, elapsed, attempts } = await stall(target);
    assert.equal(attempts, 1);
    assert.equal(result.retried, undefined);
    assert.equal(result.status, status);
    assert.deepEqual(statuses, tests);
    assert.equal(elapsed, deadline + teardownMs);
  });
}

function checkRecovery(run: Awaited<ReturnType<typeof stall>>, target: string, deadline: number) {
  const { result, statuses, elapsed, attempts } = run;
  assert.equal(attempts, 2);
  assert.match(
    result.retried ?? "",
    target.startsWith("student.") ? /sandbox host/ : /grader host/,
  );
  assert.equal(result.status, "graded");
  assert.deepEqual(statuses, ["passed", "passed"]);
  assert.equal(elapsed, deadline + 2 * teardownMs);
}

for (const role of ["student", "grader"]) {
  for (const [method, deadline] of [
    ["lease", LEASE_TIMEOUT_MS],
    ["dispose", VM_STOP_MS],
  ] as const) {
    const target = `${role}.${method}`;
    void it(`retries after a stalled ${target} despite successful heartbeats`, async () => {
      checkRecovery(await stall(target), target, deadline);
    });
  }
}

void it("bounds recovery when the stalled host also ignores disposal", async () => {
  const scenario = fc.record({
    operation: fc.integer({ min: 0, max: operations(limits).length - 1 }),
    compileTimeoutMs: fc.integer({ min: 5001, max: 10000 }),
    loadTimeoutMs: fc.integer({ min: 5001, max: 9000 }),
    graderTimeoutMs: fc.integer({ min: 9001, max: 15000 }),
    jobTimeoutMs: fc.integer({ min: 25000, max: 40000 }),
    seed: fc.nat(),
  });
  await fc.assert(
    fc.asyncProperty(scenario, async ({ operation, seed, ...timeouts }) => {
      const budgets = { ...limits, ...timeouts };
      const selected = operations(budgets)[operation];
      assert.ok(selected);
      const [target, deadline] = selected;
      const run = await stall(target, { seed, budgets, ignoreDispose: true });
      checkRecovery(run, target, deadline + VM_STOP_MS);
    }),
  );
});
