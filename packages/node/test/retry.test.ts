/** Compare a job retried after a real channel closure with a clean run. */
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import * as z from "zod";

import { runJob, type VmProvider, type VmRole } from "@dp-wasm/core";
import { DEFAULT_LIMITS, type Isolation, IsolationMode } from "@dp-wasm/model";
import { bytes, FakeRuntime, type GraderScript } from "../../core/test/fake-runtime.ts";
import { simulate } from "../../core/test/simulation.ts";
import { serveRuntime, simulatedPool } from "./simulated-pool.ts";

const Request = z.object({ t: z.literal("req"), method: z.string(), params: z.unknown() });
const Lease = z.object({ options: z.object({ role: z.enum(["student", "grader"]) }) });

// The abandoned attempt writes different output, feedback and scores. Even
// a late loss after grading must discard all of them together.
function grader(discard: boolean): GraderScript {
  return ["first", "last"].map((name) => ({
    name,
    required: true,
    async run(host) {
      const started = await host.beginTest({
        type: "beginTest",
        name,
        required: true,
        maxScore: 1,
      });
      assert.ok(started.ok);
      const { testId } = started;
      const marker = discard ? "discard" : name;
      await host.call({ type: "call", testId, payload: bytes(`print:${marker}`) });
      await host.endTest({
        type: "endTest",
        testId,
        feedback: marker,
        outcome: { kind: discard ? "fail" : "pass" },
      });
    },
  }));
}

/** Each entry selects one outgoing request to lose in that attempt. */
function grade(
  isolation: Isolation,
  seed: number,
  disconnect: readonly number[] = [],
  failRemoval = false,
) {
  return simulate(seed, async (clock) => {
    const attempts: string[][] = [];
    const losses: VmRole[] = [];
    const { pool, events } = simulatedPool(
      clock,
      { jobRemovalFails: failRemoval },
      1,
      (_pid, _events, options) => {
        const requests = attempts.at(-1);
        assert.ok(requests);
        const index = attempts.length - 1;
        const runtime = new FakeRuntime(clock);
        runtime.graders.set("g", grader(index === 0 && disconnect.length > 0));
        const { client, server } = serveRuntime(runtime, options);
        let role: VmRole;
        return {
          ...client,
          send(message) {
            const request = Request.safeParse(message);
            if (request.success) {
              const { method, params } = request.data;
              if (method === "lease") role = Lease.parse(params).options.role;
              requests.push(`${role}.${method}`);
              if (requests.length - 1 === disconnect[index]) {
                losses.push(role);
                server.close();
                return;
              }
            }
            client.send(message);
          },
        };
      },
    );
    const jobs: VmProvider = {
      lease: () => assert.fail("expected a job provider"),
      close: () => pool.close(),
      forJob(scopes) {
        events.push("attempt");
        attempts.push([]);
        return pool.forJob(scopes);
      },
    };
    const result = await runJob(
      jobs,
      {
        runtime: "fake",
        source: "s",
        submission: "s",
        fileName: "s",
        maxBytes: 100,
        limits: DEFAULT_LIMITS,
        isolation,
        graders: [{ kind: "source", name: "g", source: "g", fileName: "g", include: [] }],
      },
      clock,
    );
    await jobs.close();

    const count = disconnect.length > 0 && !failRemoval ? 2 : 1;
    assert.equal(losses.length, disconnect.length, "each requested disconnection must occur");
    assert.equal(attempts.length, count);
    assert.deepEqual(
      events.filter((event) => ["attempt", "job removed", "job remains"].includes(event)),
      attempts.flatMap(() => ["attempt", failRemoval ? "job remains" : "job removed"]),
    );
    assert.equal(
      events.filter((e) => e === "release").length,
      events.filter((e) => e === "spawn").length,
    );
    assert.equal(pool.failed.aborted, failRemoval);
    assert.equal(clock.pendingTimers, 0);
    if (count === 2) {
      assert.match(result.retried ?? "", losses[0] === "student" ? /sandbox host/ : /grader host/);
    } else assert.equal(result.retried, undefined);
    return { result, attempts, losses };
  });
}

type Run = Awaited<ReturnType<typeof grade>>;

function checkRetry(baseline: Run, retry: Run) {
  const { retried, ...fresh } = retry.result;
  assert.ok(retried);
  assert.deepEqual(retry.attempts[1], baseline.attempts[0]);
  assert.deepEqual(fresh, baseline.result);
}

void it("publishes only the fresh attempt after losing any request in a two-test job", async () => {
  const isolation = { student: "reset", grader: "reset" } as const;
  const baseline = await grade(isolation, 1);
  assert.equal(baseline.result.status, "graded");
  assert.equal(baseline.result.score, 2);
  assert.deepEqual(
    baseline.result.tests.map((test) => test.stdout),
    ["first", "last"],
  );
  const [requests] = baseline.attempts;
  assert.ok(requests?.length);
  for (const [index, request] of requests.entries()) {
    try {
      checkRetry(baseline, await grade(isolation, 1, [index]));
    } catch (cause) {
      throw new Error(`disconnect at request ${String(index)} (${request})`, { cause });
    }
  }
});

void it("retries at most once and only after confirmed cleanup across isolation modes", async () => {
  const mode = fc.constantFrom(...IsolationMode.options);
  const scenario = fc.record({
    isolation: fc.record({ student: mode, grader: mode }),
    first: fc.nat(),
    second: fc.nat(),
    outcome: fc.constantFrom("recover", "lose twice", "failed cleanup"),
    seed: fc.nat(),
  });
  await fc.assert(
    fc.asyncProperty(scenario, async ({ isolation, first, second, outcome, seed }) => {
      const baseline = await grade(isolation, seed);
      assert.equal(baseline.result.status, "graded");
      const [requests] = baseline.attempts;
      assert.ok(requests?.length);
      // Process isolation and VM reuse change the number of leases and disposals.
      // Choose only requests actually reached by this job.
      const points = [first % requests.length];
      if (outcome === "lose twice") points.push(second % requests.length);
      const run = await grade(isolation, seed, points, outcome === "failed cleanup");
      if (outcome === "recover") {
        checkRetry(baseline, run);
        return;
      }

      const { result, losses } = run;
      assert.equal(result.status, "infrastructure_error");
      assert.equal(result.verdict.kind, "error");
      if (outcome === "failed cleanup") {
        assert.match(result.error ?? "", /couldn't be torn down/);
      } else {
        assert.match(result.error ?? "", /Lost a host process twice/);
        assert.match(result.error ?? "", losses[1] === "student" ? /sandbox host/ : /grader host/);
        // A loss before the plan is known can leave no test records. Otherwise
        // even unrun tests appear once, and only the second attempt contributes.
        if (result.tests.length > 0) {
          assert.deepEqual(
            result.tests.map((test) => test.name),
            ["first", "last"],
          );
          for (const test of result.tests) {
            if (test.stdout !== undefined) assert.equal(test.stdout, test.name);
            if (test.feedback !== undefined) assert.equal(test.feedback, test.name);
          }
        }
      }
    }),
  );
});
