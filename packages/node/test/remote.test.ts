/** Compare a local VM with the framed remote provider on the same grading script. */
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";

import {
  compileGraders,
  type GraderHost,
  type GraderSource,
  LocalVmProvider,
  RemoteVmProvider,
  RpcPeer,
  runJob,
} from "@dp-wasm/core";
import { DEFAULT_LIMITS } from "@dp-wasm/model";
import {
  bytes,
  FakeRuntime,
  type FakeTest,
  type GraderScript,
  str,
} from "../../core/test/fake-runtime.ts";
import { simulate } from "../../core/test/simulation.ts";
import { assertJobResult, serveRuntime } from "./simulated-pool.ts";

function grade(
  script: GraderScript,
  remote: boolean,
  reportedTimes: FakeRuntime["reportedTimes"] = {},
) {
  return simulate(1, async (clock) => {
    const runtime = new FakeRuntime(clock);
    runtime.reportedTimes = reportedTimes;
    runtime.graders.set("g", script);
    const provider = remote
      ? new RemoteVmProvider(
          new RpcPeer(
            serveRuntime(runtime, { maxMessageBytes: 1_000_000, maxQueuedBytes: 1_000_000 }).client,
            { maxIncomingRequests: 16 },
          ),
        )
      : new LocalVmProvider({ adapters: [runtime] });
    const source: GraderSource = {
      kind: "source",
      name: "g",
      source: "g",
      fileName: "g",
      include: [],
    };
    const limits = { ...DEFAULT_LIMITS, testTimeoutMs: 20, graderTimeoutMs: 50 };
    const graders = await compileGraders(provider, "fake", [source], limits, clock);
    const result = await runJob(
      provider,
      {
        runtime: "fake",
        submission: "s",
        source: "s",
        fileName: "s",
        maxBytes: 100,
        isolation: { student: "reset", grader: "reset" },
        limits,
        graders,
      },
      clock,
    );
    await provider.close();
    assert.equal(result.status, "graded");
    assert.equal(clock.pendingTimers, 0);
    assertJobResult(result);
    return { result, graderVMs: runtime.vms.filter((vm) => vm.options.role === "grader").length };
  });
}

function timedTest(delay: number, crash = false): FakeTest {
  return {
    name: crash ? "exit" : "recycle",
    async run(host, index) {
      const start = await host.beginTest({ type: "beginTest", index });
      assert.ok(start.ok);
      const { testId } = start;
      await host.call({ type: "call", testId, payload: bytes(`delay:${String(delay)}`) });
      if (crash) await host.call({ type: "call", testId, payload: bytes("crash") });
      await host.endTest({ type: "endTest", testId, outcome: { kind: "pass" } });
    },
  };
}

void it("keeps the job serializable when two accepted call times would overflow their sum", async () => {
  const test = timedTest(3);
  const { result } = await grade([test, test], true, { call: Number.MAX_VALUE });
  assert.equal(result.studentVmMs, 6);
  assert.deepEqual(
    result.tests.map((t) => t.status),
    ["passed", "passed"],
  );
});

void it("bounds cumulative call, recycle and exit times by each test's observed duration", async () => {
  const time = fc.oneof(
    fc.constantFrom(0, 0.5, 1.49, 1.5, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE),
    fc.double({ min: 0, noNaN: true, noDefaultInfinity: true }),
  );
  await fc.assert(
    fc.asyncProperty(
      fc.record({ call: time, recycle: time, exit: time }),
      fc.integer({ min: 1, max: 15 }),
      async (times, delay) => {
        const script = [timedTest(delay), timedTest(delay, true)];
        const { result } = await grade(script, true, times);
        assert.equal(result.score, 1);
        const expected = [times.recycle, times.exit].map((last) =>
          Math.min(delay, Math.round(Math.max(times.call, last))),
        );
        assert.deepEqual(
          result.tests.map((t) => t.status),
          ["passed", "crashed"],
        );
        assert.deepEqual(
          result.tests.map((t) => t.studentVmMs),
          expected,
        );
        assert.equal(
          result.studentVmMs,
          expected.reduce((sum, t) => sum + t, 0),
        );
      },
    ),
  );
});

void it("rejects a previous test's requests over a reused grader VM even with identical names", async () => {
  let previous: { host: GraderHost; testId: string } | undefined;
  const test: FakeTest = {
    name: "same",
    maxScore: 1,
    required: true,
    async run(host, index) {
      if (previous) {
        const stale = await previous.host.beginTest({ type: "beginTest", index: 0 });
        assert.equal(stale.ok, false);
      }
      const started = await host.beginTest({ type: "beginTest", index });
      assert.ok(started.ok);
      const { testId } = started;
      if (previous) {
        const { host: old, testId: id } = previous;
        assert.equal(
          (await old.call({ type: "call", testId: id, payload: bytes("print:stale") })).outcome,
          "invalid",
        );
        assert.equal(
          (await old.rejectReply({ type: "rejectReply", testId: id, detail: "stale" })).ok,
          false,
        );
        assert.equal(
          (await old.endTest({ type: "endTest", testId: id, outcome: { kind: "fail" } })).ok,
          false,
        );
      }
      previous = { host, testId };
      await host.endTest({ type: "endTest", testId, outcome: { kind: "pass" } });
    },
  };
  const { result, graderVMs } = await grade([test, test], true);
  assert.equal(graderVMs, 2); // One compiler and one VM running both tests.
  assert.deepEqual(
    result.tests.map((t) => [t.status, t.score, t.calls, t.stdout]),
    [
      ["passed", 1, 0, undefined],
      ["passed", 1, 0, undefined],
    ],
  );
});

void it("applies only the compiled limits and scores even when a local caller supplies extra fields", async () => {
  const script: GraderScript = [true, false].map((student) => ({
    name: "same",
    maxScore: 2,
    required: true,
    timeoutMs: student ? 3 : 15,
    graderTimeoutMs: student ? 10 : 4,
    async run(host, index) {
      const extra = { name: "other", maxScore: 100, timeoutMs: 1, graderTimeoutMs: 1 };
      const started = await host.beginTest({ type: "beginTest", index, ...extra });
      assert.ok(started.ok);
      await host.call({ type: "call", testId: started.testId, payload: bytes("hang") });
      await host.endTest({ type: "endTest", testId: started.testId, outcome: { kind: "pass" } });
    },
  }));
  const { result } = await grade(script, false);
  assert.deepEqual(
    result.tests.map((t) => [t.name, t.maxScore, t.required, t.status, t.studentVmMs]),
    [
      ["same", 2, true, "timeout", 3],
      ["same", 2, true, "grader_timeout", 4],
    ],
  );
});

void it("grades the same call sequences locally and over framed RPC", async () => {
  const command = fc.constantFrom(
    "get",
    "put:value",
    "print:hello",
    "delay:3",
    "crash",
    "hang",
    "echo:ok",
  );
  const test = fc.array(command, { minLength: 1, maxLength: 5 });
  await fc.assert(
    fc.asyncProperty(fc.array(test, { minLength: 1, maxLength: 6 }), async (tests) => {
      const script: GraderScript = tests.map((commands) => ({
        name: "repeat",
        async run(host, index) {
          const started = await host.beginTest({ type: "beginTest", index });
          assert.ok(started.ok);
          const replies: string[] = [];
          for (const command of commands) {
            const reply = await host.call({
              type: "call",
              testId: started.testId,
              payload: bytes(command),
            });
            replies.push(reply.outcome === "ok" ? str(reply.payload) : reply.outcome);
          }
          await host.endTest({
            type: "endTest",
            testId: started.testId,
            outcome: { kind: "pass" },
            feedback: JSON.stringify(replies),
          });
        },
      }));
      const local = await grade(script, false);
      assert.ok(local.result.tests.every((t) => t.feedback !== undefined));
      assert.deepEqual(await grade(script, true), local);
    }),
  );
});
