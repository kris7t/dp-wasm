/** Check the published result of a job against the criteria of its individual graders. */
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";

import {
  compileGraders,
  type GraderSource,
  LocalVmProvider,
  runJob,
  type TestOutcome,
} from "@dp-wasm/core";
import { DEFAULT_ISOLATION, DEFAULT_LIMITS, type MinScore, type Required } from "@dp-wasm/model";
import { bytes, FakeRuntime, type FakeTest } from "./fake-runtime.ts";
import { simulate } from "./simulation.ts";

interface Grader {
  tests: FakeTest[];
  minScore?: MinScore;
}

function grade(scripts: Grader[], jobTimeoutMs = DEFAULT_LIMITS.jobTimeoutMs, seed = 1) {
  return simulate(seed, async (clock) => {
    const runtime = new FakeRuntime(clock);
    const provider = new LocalVmProvider({ adapters: [runtime] });
    const limits = { ...DEFAULT_LIMITS, jobTimeoutMs };
    const sources = scripts.map(({ tests, minScore }, index): GraderSource => {
      const name = `g${String(index)}`;
      runtime.graders.set(name, tests);
      return { kind: "source", name, source: name, fileName: name, include: [], minScore };
    });
    const graders = await compileGraders(provider, "fake", sources, limits, clock);
    const result = await runJob(
      provider,
      {
        runtime: "fake",
        submission: "s",
        source: "s",
        fileName: "s",
        maxBytes: 100,
        isolation: DEFAULT_ISOLATION,
        limits,
        graders,
      },
      clock,
    );
    await provider.close();
    assert.equal(result.status, "graded");
    // At a tie the fake student's delay can still be due when the job returns.
    // Deliver that late reply and check that the published result stays final.
    if (result.durationMs === jobTimeoutMs) {
      const published = structuredClone(result);
      await runtime.delay(1);
      assert.deepEqual(result, published);
    }
    assert.equal(clock.pendingTimers, 0);
    return result;
  });
}

// Each test takes exactly 1 ms. Names deliberately repeat within and across graders.
function award(maxScore: number, outcome: TestOutcome, required?: Required): FakeTest {
  const test = { name: "check", maxScore, ...(required === undefined ? {} : { required }) };
  return {
    ...test,
    async run(host, index) {
      const started = await host.beginTest({ type: "beginTest", index });
      assert.ok(started.ok);
      const { testId } = started;
      await host.call({ type: "call", testId, payload: bytes("delay:1") });
      await host.endTest({ type: "endTest", testId, outcome });
    },
  };
}

void it("combines all ordered pairs of grader verdicts and reports only the decisive reasons", async () => {
  const failedGate = award(0, { kind: "fail" }, true);
  const gates = {
    none: [award(0, { kind: "fail" })],
    passed: [award(0, { kind: "pass" }, true)],
    failed: [failedGate],
    error: [failedGate, award(0, { kind: "grader_error", error: "broken" })],
  };
  const priority = ["none", "passed", "failed", "error"] as const;
  for (const left of priority) {
    for (const right of priority) {
      const pair = [left, right];
      const result = await grade(
        pair.map((kind) => ({
          tests: [award(0.1, { kind: "pass" }), ...gates[kind]],
        })),
      );
      assert.equal(result.score, 0.2);
      assert.equal(result.maxScore, 0.2);
      assert.deepEqual(
        result.graders.map((g) => g.verdict.kind),
        pair,
      );
      const kind = priority.findLast((candidate) => pair.includes(candidate));
      assert.equal(result.verdict.kind, kind);
      if (result.verdict.kind === "error" || result.verdict.kind === "failed") {
        const reason =
          kind === "error" ? 'test "check" failed in the grader' : 'required test "check" failed';
        assert.deepEqual(
          result.verdict.reasons,
          pair.flatMap((v, i) => (v === kind ? [`g${String(i)}: ${reason}`] : [])),
        );
      }
    }
  }
});

void it("keeps each grader's minimum and required score separate down to one micropoint", async () => {
  // With 100 * scale points per test, p millionths of a percent is
  // exactly p * scale micropoints per test. The two margins alone decide
  // which criteria are met, without converting any scores back from floats.
  const margin = fc.constantFrom(-1, 0, 1);
  const grader = fc.record({
    scale: fc.integer({ min: 1, max: 5000 }),
    p: fc.integer({ min: 2, max: 99_999_998 }),
    first: margin,
    second: margin,
    minimum: fc.constantFrom("points", "percent", "none"),
    required: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(grader, { minLength: 2, maxLength: 6 }), async (cases) => {
      const scripts = cases.map(({ scale, p, first, second, minimum, required }): Grader => {
        const target = p * scale;
        const part = (delta: number, threshold?: number) =>
          award(100 * scale, { kind: "score", score: (target + delta) / 1e6 }, threshold);
        const tests = [part(first, required ? target / 1e6 : undefined), part(second)];
        if (minimum === "percent")
          return { tests, minScore: { kind: "percent", percent: p / 1e6 } };
        if (minimum === "points")
          return { tests, minScore: { kind: "points", points: (2 * target) / 1e6 } };
        return { tests };
      });
      const result = await grade(scripts);
      let total = 0;
      let maximum = 0;
      const expected = cases.map(({ scale, p, first, second, minimum, required }, i) => {
        const earned = 2 * p * scale + first + second;
        const maxScore = 200 * scale;
        total += earned;
        maximum += maxScore;
        const missed =
          Number(required && first < 0) + Number(minimum !== "none" && first + second < 0);
        const kind = missed ? "failed" : required || minimum !== "none" ? "passed" : "none";
        return { name: `g${String(i)}`, score: earned / 1e6, maxScore, kind, missed };
      });
      assert.equal(result.score, total / 1e6);
      assert.equal(result.maxScore, maximum);
      assert.deepEqual(
        result.graders.map(({ name, score, maxScore, verdict }) => ({
          name,
          score,
          maxScore,
          kind: verdict.kind,
          missed: "reasons" in verdict ? verdict.reasons.length : 0,
        })),
        expected,
      );
      const failures = result.graders.flatMap(({ name, verdict }) =>
        verdict.kind === "failed" ? verdict.reasons.map((reason) => `${name}: ${reason}`) : [],
      );
      if (failures.length > 0) {
        assert.equal(result.verdict.kind, "failed");
        assert.deepEqual(result.verdict.reasons, failures);
      } else {
        assert.equal(
          result.verdict.kind,
          expected.some((g) => g.kind === "passed") ? "passed" : "none",
        );
      }
    }),
    {
      // 116 / 200 * 100 rounds below 58 in floating point. The second
      // grader reaches its total but misses the first test's requirement.
      examples: [
        [
          [
            { scale: 1, p: 58_000_000, first: 0, second: 0, minimum: "percent", required: false },
            { scale: 1, p: 29_000_000, first: -1, second: 1, minimum: "points", required: true },
          ],
        ],
      ],
    },
  );
});

function sum(scores: number[]) {
  return scores.reduce((a, b) => a + b, 0);
}

void it("keeps the full planned maximum when the job deadline interrupts any grader", async () => {
  const plan = fc.array(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 1, maxLength: 5 });
  await fc.assert(
    fc.asyncProperty(
      fc.array(plan, { minLength: 2, maxLength: 5 }),
      fc.nat(),
      fc.nat(),
      async (plans, index, seed) => {
        const maxima = plans.flat();
        const completed = index % maxima.length;
        const scripts = plans.map((scores) => ({
          tests: scores.map((max) => award(max, { kind: "pass" }, true)),
        }));
        // A reply exactly at the deadline is too late, whichever timer ran first.
        const result = await grade(scripts, completed + 1, seed);
        assert.equal(result.durationMs, completed + 1);
        assert.equal(result.verdict.kind, "error");
        assert.equal(result.score, sum(maxima.slice(0, completed)));
        assert.equal(result.maxScore, sum(maxima));
        assert.deepEqual(
          result.tests.map((t) => [t.status, t.score, t.maxScore, t.calls]),
          maxima.map((max, i) => [
            i < completed ? "passed" : "error",
            i < completed ? max : 0,
            max,
            i <= completed ? 1 : 0,
          ]),
        );
        let remaining = completed;
        for (const [i, scores] of plans.entries()) {
          const summary = result.graders[i];
          assert.ok(summary);
          assert.equal(summary.score, sum(scores.slice(0, remaining)));
          assert.equal(summary.maxScore, sum(scores));
          assert.equal(summary.verdict.kind, remaining >= scores.length ? "passed" : "error");
          remaining = Math.max(0, remaining - scores.length);
        }
      },
    ),
  );
});
