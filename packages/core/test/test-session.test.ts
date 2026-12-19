/** The grader's observable contract, independent of how TestSession implements it. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import {
  type Clock,
  compileGraders,
  type GraderSource,
  Deadline,
  type GraderHost,
  type HostLosses,
  type JobSpec,
  LocalVmProvider,
  runJob,
  type TestOutcome,
  type VmProvider,
  vmOptions,
} from "@dp-wasm/core";
import { DEFAULT_ISOLATION, DEFAULT_LIMITS, type TestResult } from "@dp-wasm/model";
import { Leases } from "../src/job/leases.ts";
import { TestSession } from "../src/job/test-session.ts";
import { VmPool } from "../src/job/vm-pool.ts";
import { bytes, FakeRuntime, str } from "./fake-runtime.ts";
import { explore, simulate } from "./simulation.ts";

const spec: JobSpec<GraderSource> = {
  submission: "s",
  runtime: "fake",
  source: "s",
  fileName: "s",
  maxBytes: 100,
  limits: { ...DEFAULT_LIMITS, jobTimeoutMs: 100, graderTimeoutMs: 50, testTimeoutMs: 20 },
  isolation: { ...DEFAULT_ISOLATION, student: "reset" },
  graders: [{ kind: "source", name: "g", fileName: "g", source: "g", include: [] }],
};
const planned = { name: "one", maxScore: 2, required: true } as const;

async function begin(host: GraderHost, index = 0) {
  const reply = await host.beginTest({ type: "beginTest", index });
  assert.ok(reply.ok);
  return reply.testId;
}

function call(host: GraderHost, testId: string, command: string) {
  return host.call({ type: "call", testId, payload: bytes(command) });
}

function end(host: GraderHost, testId: string, outcome: TestOutcome = { kind: "pass" }) {
  return host.endTest({ type: "endTest", testId, outcome });
}

/** One job. Successive sessions share the real leases, VM pool and results array. */
function fixture(clock: Clock) {
  const runtime = new FakeRuntime(clock);
  const provider = new LocalVmProvider({ adapters: [runtime] });
  const jobDeadline = new Deadline(spec.limits.jobTimeoutMs, undefined, clock);
  const leases = new Leases(provider, "fake", { deadline: jobDeadline });
  const students = new VmPool({
    leases,
    jobDeadline,
    vmOptions: vmOptions("student", spec.limits),
    mode: spec.isolation.student,
    recycleTimeoutMs: 10,
  });
  const tests: TestResult[] = [];
  return {
    runtime,
    tests,
    session: (index = 0, name: string = planned.name) => {
      return new TestSession({
        students,
        spec,
        grader: "g",
        planned: { ...planned, name },
        index,
        artifact: bytes("s"),
        jobDeadline,
        tests,
      });
    },
    finish: async () => {
      await students.close();
      assert.deepEqual(await leases.close(), { kind: "clean" });
      jobDeadline.cancel();
      await provider.close();
      assert.ok(runtime.vms.every((vm) => vm.torndown));
      return tests;
    },
  };
}

const commands = [
  "begin",
  "call",
  "crash",
  "reject",
  "pass",
  "partial",
  "close",
  "student",
  "grader",
] as const;
type Action = (typeof commands)[number];

/** A trace oracle. The first accepted ending fixes the record. A host loss
 * also invalidates the attempt, even if a result was already recorded. */
function model(actions: readonly Action[]) {
  let phase: "waiting" | "open" | "ended" | "host_failed" = "waiting";
  let failure: "protocol_error" | "crashed" | undefined;
  let calls = 0;
  let result: Pick<TestResult, "status" | "score"> | undefined;
  let feedback: string | undefined;
  const losses: HostLosses = {};
  const replies: (boolean | string)[] = [];
  for (const action of actions) {
    const open = phase === "open";
    switch (action) {
      case "begin":
        replies.push(phase === "waiting");
        if (phase === "waiting") phase = "open";
        break;
      case "call":
      case "crash":
        if (open && !failure) {
          calls++;
          if (action === "crash") failure = "crashed";
        }
        replies.push(open ? (failure ?? "ok") : "invalid");
        break;
      case "reject":
        replies.push(open);
        if (open) failure ??= "protocol_error";
        break;
      case "pass":
      case "partial":
        replies.push(open);
        if (!open) break;
        result =
          action === "pass" ? { status: "passed", score: 2 } : { status: "failed", score: 0.5 };
        feedback = action === "partial" ? "Explicit" : failure ? "Fallback" : undefined;
        phase = "ended";
        break;
      case "close":
        if (phase !== "host_failed") phase = "ended";
        break;
      case "student":
      case "grader":
        losses[action] = action;
        phase = "host_failed";
        break;
    }
  }
  return {
    replies,
    result: {
      calls,
      feedback,
      ...(failure ? { status: "crashed", score: 0 } : (result ?? { status: "error", score: 0 })),
    },
    conclusion: phase === "host_failed" ? { kind: "host_lost", losses } : { kind: "recorded" },
  };
}

async function checkRace(clock: Clock, events: readonly { action: Action; at: number }[]) {
  const { runtime, session, finish } = fixture(clock);
  runtime.teardownMs.student = 2;
  const host = session();
  const order: Action[] = [];
  let id = "unissued";
  async function issue(action: Action) {
    switch (action) {
      case "begin": {
        const reply = await host.beginTest({ type: "beginTest", index: 0 });
        if (reply.ok) id = reply.testId;
        return reply.ok;
      }
      case "call":
      case "crash":
        return (await call(host, id, action === "crash" ? "crash" : "echo:x")).outcome;
      case "reject":
        return (await host.rejectReply({ type: "rejectReply", testId: id, detail: "invalid" })).ok;
      case "pass":
      case "partial": {
        const outcome: TestOutcome =
          action === "pass" ? { kind: "pass" } : { kind: "score", score: 0.5 };
        return (
          await host.endTest({
            type: "endTest",
            testId: id,
            outcome,
            failureFeedback: "Fallback",
            ...(action === "partial" ? { feedback: "Explicit" } : {}),
          })
        ).ok;
      }
      case "close":
        await host.close("closed");
        return undefined;
      case "student":
      case "grader":
        host.loseHosts({ [action]: action });
        return undefined;
    }
  }

  // An ending may still be waiting on teardown when another command arrives.
  // Collect replies in issue order, regardless of which promise settles first.
  const pending: ReturnType<typeof issue>[] = [];
  await Promise.all(
    events.map(async ({ action, at }) => {
      await runtime.delay(at);
      order.push(action);
      pending.push(issue(action));
    }),
  );
  const replies = (await Promise.all(pending)).filter((reply) => reply !== undefined);
  const conclusion = await host.conclude({ kind: "returned" });
  await host.close("again");
  const tests = await finish();
  const trace = order.join(", ");
  assert.equal(tests.length, 1, trace);
  const [record] = tests;
  assert.ok(record);
  const { calls, score, status, feedback, grader, name, maxScore, required } = record;
  assert.deepEqual({ grader, name, maxScore, required }, { grader: "g", ...planned }, trace);
  assert.deepEqual(
    { replies, result: { calls, score, status, feedback }, conclusion },
    model(order),
    trace,
  );
  return order;
}

void describe("TestSession grading integrity", () => {
  for (const actions of [
    ["begin", "call", "reject", "pass", "close"],
    ["begin", "crash", "reject", "partial", "pass"],
    ["begin", "pass", "close", "student", "grader"],
  ] as const) {
    void it(`matches the reference model for every ordering of ${actions.join(", ")}`, async () => {
      const events = actions.map((action) => ({ action, at: 1 }));
      const runs = await explore((clock) => checkRace(clock, events));
      assert.equal(new Set(runs.map((order) => order.join())).size, 120);
    });
  }

  void it("matches the model for repeated commands during and after a test", async () => {
    // Start open so every trace exercises a live session. Keep events close
    // enough to race teardown and well before any deadline.
    const event = fc.record({
      action: fc.constantFrom(...commands),
      at: fc.integer({ min: 1, max: 6 }),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(event, { minLength: 1, maxLength: 24, size: "max" }),
        fc.nat(),
        async (events, seed) => {
          await simulate(seed, (clock) =>
            checkRace(clock, [{ action: "begin", at: 0 }, ...events]),
          );
        },
      ),
    );
  });
});

async function timedCalls(
  runtime: FakeRuntime,
  limits: JobSpec["limits"],
  timeoutMs: number,
  calls: readonly { work: number; gap: number }[],
  finalCommand: string,
) {
  const provider = new LocalVmProvider({ adapters: [runtime] });
  const replies: string[] = [];
  runtime.graders.set("g", [
    {
      ...planned,
      timeoutMs,
      async run(host, index) {
        const started = await host.beginTest({ type: "beginTest", index });
        assert.ok(started.ok);
        const { testId } = started;
        for (const { work, gap } of calls) {
          replies.push((await call(host, testId, `delay:${String(work)}`)).outcome);
          await runtime.delay(gap);
        }
        const final = await call(host, testId, finalCommand);
        replies.push(final.outcome);
        if (final.outcome === "timeout") {
          replies.push((await call(host, testId, "echo:late")).outcome);
        }
        await end(host, testId);
      },
    },
  ]);
  const result = await runJob(provider, { ...spec, limits }, runtime.clock);
  await provider.close();
  return { result, replies };
}

void describe("grading at a deadline", () => {
  // The fake call (or a grader with no call) returns at t=5. The three
  // budgets start at t=0. Only the deadlines set to 5 can be reached.
  for (const [jobTimeoutMs, graderTimeoutMs, testTimeoutMs, status] of [
    [5, 50, 20, "error"],
    [100, 5, 20, "grader_timeout"],
    [100, 50, 5, "timeout"],
    [5, 5, 20, "error"],
    [5, 50, 5, "error"],
    [100, 5, 5, "grader_timeout"],
    [5, 5, 5, "error"],
  ] as const) {
    const budgets = [jobTimeoutMs, graderTimeoutMs, testTimeoutMs].join("/");
    void it(`records ${status} with job/grader/student budgets of ${budgets} ms`, async () => {
      const runs = await explore(async (clock) => {
        const runtime = new FakeRuntime(clock);
        const provider = new LocalVmProvider({ adapters: [runtime] });
        const limits = { ...spec.limits, jobTimeoutMs, graderTimeoutMs, testTimeoutMs };
        runtime.graders.set("g", [
          {
            ...planned,
            async run(host, index) {
              const id = await begin(host, index);
              if (testTimeoutMs === 5) await call(host, id, "delay:5");
              else await runtime.delay(5);
              await host.endTest({
                type: "endTest",
                testId: id,
                outcome: { kind: "pass" },
                failureFeedback: "Too slow",
              });
            },
          },
          {
            ...planned,
            name: "next",
            async run(host, index) {
              await end(host, await begin(host, index));
            },
          },
        ]);
        const result = await runJob(provider, { ...spec, limits }, clock);
        await provider.close();
        return result;
      });
      assert.ok(runs.length >= 2);
      for (const result of runs) {
        const expired = jobTimeoutMs === 5;
        assert.equal(result.tests[0]?.feedback, status === "timeout" ? "Too slow" : undefined);
        assert.deepEqual(
          result.tests.map((t) => [t.name, t.status, t.score]),
          [
            ["one", status, 0],
            ["next", expired ? "error" : "passed", expired ? 0 : 2],
          ],
        );
        if (expired)
          assert.deepEqual(
            result.tests.map((t) => t.detail),
            ["Grading timed out.", "Grading timed out."],
          );
        assert.equal(result.score, expired ? 0 : 2);
      }
    });
  }

  void it("credits no VM request time for a test without calls, even if recycling reports some", async () => {
    await simulate(1, async (clock) => {
      const { runtime, session, finish } = fixture(clock);
      runtime.bootMs.student = 3;
      runtime.reportedTimes.recycle = 2;
      const host = session();
      assert.ok((await end(host, await begin(host))).ok);
      const [record] = await finish();
      assert.equal(record?.gradingWallMs, 3);
      assert.equal(record.studentVmMs, 0);
    });
  });

  void it("charges only student work across calls, including a final interrupted call", async () => {
    const scenario = fc.record({
      calls: fc.array(fc.record({ work: fc.integer({ min: 1, max: 10 }), gap: fc.nat(20) }), {
        minLength: 1,
        maxLength: 16,
      }),
      last: fc.integer({ min: 1, max: 10 }),
      studentBoot: fc.nat(5),
      graderBoot: fc.nat(5),
      lower: fc.boolean(),
      status: fc.constantFrom("passed", "timeout", "grader_timeout", "error"),
      seed: fc.nat(),
    });
    await fc.assert(
      fc.asyncProperty(
        scenario,
        async ({ calls, last, studentBoot, graderBoot, lower, status, seed }) => {
          // Only the last call can reach a deadline. Place each other limit
          // one millisecond beyond the expected end, on its own clock.
          const studentMs = calls.reduce((sum, c) => sum + c.work, last);
          const testMs = studentMs + studentBoot + calls.reduce((sum, c) => sum + c.gap, 0);
          // One grader VM compiles the grader and another runs the test.
          const gradingMs = testMs + 2 * graderBoot;
          const jobMs = gradingMs + studentBoot;
          const budget = studentMs + (status === "timeout" ? 0 : 1);
          const timeoutMs = lower ? budget : budget + 1;
          const limits = {
            ...spec.limits,
            testTimeoutMs: lower ? budget + 1 : budget,
            graderTimeoutMs: testMs + (status === "grader_timeout" ? 0 : 1),
            jobTimeoutMs: jobMs + (status === "error" ? 0 : 1),
          };
          await simulate(seed, async (clock) => {
            const runtime = new FakeRuntime(clock);
            runtime.bootMs.student = studentBoot;
            runtime.bootMs.grader = graderBoot;
            const finalCommand = status === "passed" ? `delay:${String(last)}` : "hang";
            const { result, replies } = await timedCalls(
              runtime,
              limits,
              timeoutMs,
              calls,
              finalCommand,
            );
            assert.equal(result.status, "graded");
            const [record] = result.tests;
            assert.ok(record);
            assert.equal(record.status, status);
            assert.equal(record.calls, calls.length + 1);
            assert.equal(record.studentVmMs, studentMs);
            assert.equal(record.gradingWallMs, testMs);
            assert.equal(result.studentVmMs, studentMs);
            assert.equal(result.gradingWallMs, gradingMs);
            assert.equal(result.durationMs, jobMs);
            const expected = calls.map(() => "ok");
            if (status === "timeout") expected.push("timeout", "timeout");
            else expected.push(status === "passed" ? "ok" : "crashed");
            assert.deepEqual(replies, expected);
            assert.equal(clock.pendingTimers, 0);
          });
        },
      ),
    );
  });

  void it("starts no test if the grader VM arrives at the job deadline", async () => {
    const runs = await explore(async (clock) => {
      const runtime = new FakeRuntime(clock);
      const provider = new LocalVmProvider({ adapters: [runtime] });
      let started = 0;
      runtime.graders.set("g", [
        {
          ...planned,
          run() {
            started++;
            return Promise.resolve();
          },
        },
      ]);
      const graders = await compileGraders(provider, "fake", spec.graders, spec.limits, clock);
      runtime.bootMs.grader = 5;
      const limits = { ...spec.limits, jobTimeoutMs: 5 };
      const result = await runJob(provider, { ...spec, graders, limits }, clock);
      await provider.close();
      assert.equal(started, 0);
      assert.ok(runtime.vms.every((vm) => vm.torndown));
      assert.deepEqual(
        result.tests.map((t) => t.detail),
        ["Grading timed out."],
      );
      return result;
    });
    assert.ok(runs.length >= 2);
  });

  void it("preserves a failure decided before both wall-clock deadlines", async () => {
    await explore(async (clock) => {
      const runtime = new FakeRuntime(clock);
      const provider = new LocalVmProvider({ adapters: [runtime] });
      runtime.graders.set("g", [
        {
          ...planned,
          async run(host, index) {
            const id = await begin(host, index);
            await call(host, id, "crash");
            await runtime.delay(5);
            await end(host, id);
          },
        },
      ]);
      const limits = { ...spec.limits, jobTimeoutMs: 5, graderTimeoutMs: 5 };
      const result = await runJob(provider, { ...spec, limits }, clock);
      await provider.close();
      assert.equal(result.tests[0]?.status, "crashed");
      assert.equal(result.score, 0);
    });
  });
});

void describe("calls across test boundaries", () => {
  void it("serializes calls and never recycles a VM with a call in flight", async () => {
    const runs = await explore(async (clock) => {
      const { session, runtime, finish } = fixture(clock);
      const first = session();
      const id = await begin(first);
      const replies = Promise.all(
        ["delay:4", "put:value", "get"].map(async (command) => {
          const reply = await call(first, id, command);
          return reply.outcome === "ok" ? str(reply.payload) : reply.outcome;
        }),
      );
      await runtime.delay(4);
      assert.ok((await end(first, id)).ok);
      const second = session(1, "two");
      const next = await begin(second, 1);
      const answer = await call(second, next, "get");
      assert.deepEqual(answer, { outcome: "ok", payload: bytes("") });
      await end(second, next);
      const result = await replies;
      const tests = await finish();
      const reused = runtime.vms.length === 1;
      assert.deepEqual(
        result,
        reused ? ["ok", "loaded=s", "value"] : ["crashed", "crashed", "crashed"],
      );
      assert.deepEqual(
        tests.map((t) => t.calls),
        [reused ? 3 : 1, 1],
      );
      return reused;
    });
    assert.deepEqual(new Set(runs), new Set([true, false]));
  });

  void it("ignores stale requests on both sessions when a VM is reused", async () => {
    await simulate(1, async (clock) => {
      const { session, runtime, finish, tests } = fixture(clock);
      const first = session();
      const old = await begin(first);
      await end(first, old);
      const snapshot = structuredClone(tests);
      const second = session(1, "two");
      const id = await begin(second, 1);
      assert.notEqual(old, id);
      assert.equal(runtime.vms.length, 1);
      for (const host of [first, second]) {
        assert.equal((await call(host, old, "put:stale")).outcome, "invalid");
        assert.equal(
          (await host.rejectReply({ type: "rejectReply", testId: old, detail: "stale" })).ok,
          false,
        );
        assert.equal((await end(host, old, { kind: "fail" })).ok, false);
      }
      assert.deepEqual(tests, snapshot);
      assert.deepEqual(await call(second, id, "get"), { outcome: "ok", payload: bytes("") });
      await end(second, id);
      await finish();
      assert.deepEqual(
        tests.map((t) => [t.status, t.calls]),
        [
          ["passed", 0],
          ["passed", 1],
        ],
      );
    });
  });
});

void describe("scores and retries", () => {
  void it("selects failure feedback from the recorded VM outcome", async () => {
    await simulate(1, async (clock) => {
      const { session, finish } = fixture(clock);
      for (const [index, feedback] of [undefined, "Explicit"].entries()) {
        const host = session(index);
        const testId = await begin(host, index);
        assert.equal((await call(host, testId, "crash")).outcome, "crashed");
        await host.endTest({
          type: "endTest",
          testId,
          outcome: { kind: "pass" },
          failureFeedback: "Fallback",
          ...(feedback === undefined ? {} : { feedback }),
        });
      }
      const tests = await finish();
      assert.deepEqual(
        tests.map(({ status, score, feedback }) => [status, score, feedback]),
        [
          ["crashed", 0, "Fallback"],
          ["crashed", 0, "Explicit"],
        ],
      );
    });
  });

  void it("clamps and rounds each verdict and sums exactly, even with repeated test names", async () => {
    await simulate(1, async (clock) => {
      const runtime = new FakeRuntime(clock);
      const provider = new LocalVmProvider({ adapters: [runtime] });
      const cases = [
        [0, { kind: "pass" }, 0, "passed"],
        [0, { kind: "fail" }, 0, "failed"],
        [2, { kind: "score", score: -1 }, 0, "failed"],
        [2, { kind: "score", score: 3 }, 2, "passed"],
        [2, { kind: "score", score: 1.9999996 }, 2, "passed"],
        [2, { kind: "score", score: 1.9999994 }, 1.999999, "failed"],
        [2, { kind: "score", score: 1 - 0.9 }, 0.1, "failed"],
        [2, { kind: "score", score: 0.2 }, 0.2, "failed"],
        [2, { kind: "grader_error", error: "failed" }, 0, "grader_error"],
      ] as const;
      runtime.graders.set(
        "g",
        cases.map(([maxScore, outcome]) => ({
          name: "same",
          maxScore,
          async run(host, index) {
            const started = await host.beginTest({ type: "beginTest", index });
            assert.ok(started.ok);
            await host.endTest({
              type: "endTest",
              testId: started.testId,
              outcome,
              failureFeedback: "Fallback",
            });
          },
        })),
      );
      const result = await runJob(provider, spec, clock);
      await provider.close();
      assert.equal(result.status, "graded");
      assert.deepEqual(
        result.tests.map((t) => [t.maxScore, t.score, t.status]),
        cases.map(([max, , score, status]) => [max, score, status]),
      );
      assert.equal(result.score, 6.299999);
      assert.deepEqual(
        result.tests.map((t) => t.feedback),
        cases.map(([, , , status]) => (status === "failed" ? "Fallback" : undefined)),
      );
      assert.equal(result.graders[0]?.score, result.score);
      assert.equal(result.maxScore, 14);
      assert.equal(result.verdict.kind, "error");
    });
  });

  void it("reports the fresh attempt alone after losing a host during release", async () => {
    await simulate(2, async (clock) => {
      function attempt(lost: boolean) {
        const runtime = new FakeRuntime(clock);
        const provider = new LocalVmProvider({ adapters: [runtime] });
        runtime.graders.set("g", [
          {
            ...planned,
            async run(host, index) {
              const id = await begin(host, index);
              await call(host, id, lost ? "print:discard" : "print:keep");
              await host.endTest({
                type: "endTest",
                testId: id,
                outcome: lost ? { kind: "pass" } : { kind: "fail" },
                feedback: lost ? "discard" : "keep",
              });
            },
          },
        ]);
        return provider;
      }
      const fresh = attempt(false);
      const baseline = await runJob(fresh, spec, clock);
      await fresh.close();
      assert.equal(baseline.tests[0]?.stdout, "keep");
      assert.equal(baseline.score, 0);

      let attempts = 0;
      const jobs: VmProvider = {
        lease: () => assert.fail("expected a job provider"),
        close: () => Promise.resolve(),
        forJob() {
          const lost = ++attempts === 1;
          const provider = attempt(lost);
          let notify: ((losses: HostLosses) => void) | undefined;
          return {
            lease: provider.lease.bind(provider),
            onHostLost(handler: (losses: HostLosses) => void) {
              notify = handler;
              return () => {
                notify = undefined;
              };
            },
            async close() {
              if (lost) notify?.({ student: "disconnected" });
              await provider.close();
            },
          };
        },
      };
      const { retried, ...result } = await runJob(jobs, spec, clock);
      await jobs.close();
      assert.equal(attempts, 2);
      assert.match(retried ?? "", /disconnected/);
      assert.deepEqual(result, baseline);
    });
  });
});
