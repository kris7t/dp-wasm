import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import { checkPlan, type CompiledGrader } from "@dp-wasm/core";
import type { JobResult, TestResult } from "@dp-wasm/model";

import { explore, race, simulate } from "../../core/test/simulation.ts";
import { gradeAndReport, gradeBatch } from "../src/batch.ts";
import { details, needsReview, summary } from "../src/report.ts";

function graded(submission: string, tests: TestResult[] = []): JobResult {
  return {
    submission,
    status: "graded",
    compile: { ok: true, diagnostics: [] },
    tests,
    score: tests.reduce((sum, t) => sum + t.score, 0),
    maxScore: 3,
    graders: [],
    verdict: { kind: "none" },
    durationMs: 1500,
  };
}

/** A compiled grader with a required test. */
const checked = checkPlan([{ name: "t", maxScore: 3, required: true }], undefined);
assert.ok(checked.ok);
const GRADERS: CompiledGrader[] = [
  { kind: "compiled", name: "hidden", artifact: new Uint8Array(), plan: checked.plan },
];

function test(name: string, fields: Partial<TestResult>): TestResult {
  return {
    grader: "hidden",
    name,
    status: "passed",
    score: 1,
    maxScore: 1,
    calls: 1,
    durationMs: 1,
    ...fields,
  };
}

void describe("gradeBatch", () => {
  void it("grades the other submissions when one can't be read, in order", async () => {
    const last = Promise.withResolvers<undefined>();
    const results = await gradeBatch({
      files: ["a.ex", "unreadable.ex", "c.ex"],
      concurrency: 2,
      graders: GRADERS,
      read: (file) =>
        file === "unreadable.ex"
          ? Promise.reject(new Error("EACCES: permission denied"))
          : Promise.resolve(file),
      // The first finishes last.
      grade: async (file) => {
        if (file === "a.ex") await last.promise;
        return graded(file);
      },
      onResult(result) {
        if (result.submission === "c.ex") last.resolve(undefined);
      },
    });
    assert.deepEqual(
      results.map((r) => [r.submission, r.status, r.maxScore]),
      [
        ["a.ex", "graded", 3],
        ["unreadable.ex", "input_error", 3],
        ["c.ex", "graded", 3],
      ],
    );
    assert.equal(results[1]?.error, "The submission couldn't be read: EACCES: permission denied");
    // Not graded, so there is no verdict to give.
    assert.deepEqual(results[1].verdict, {
      kind: "error",
      reasons: [
        "The submission couldn't be read: EACCES: permission denied",
        "hidden: 1 of its tests didn't run",
      ],
    });
    assert.deepEqual(results.map(needsReview), [false, true, false]);
  });

  void it("stops at once, leaving out the submissions not graded yet", async () => {
    const stop = new AbortController();
    const seen: string[] = [];
    const results = await gradeBatch({
      files: ["a.ex", "slow.ex", "c.ex", "d.ex"],
      concurrency: 2,
      graders: GRADERS,
      read: (file) => Promise.resolve(file),
      // "slow.ex" is being graded when the batch stops; it never finishes.
      grade: async (file) => {
        if (file === "slow.ex") return new Promise<JobResult>(() => undefined);
        if (file === "c.ex") stop.abort();
        return graded(file);
      },
      signal: stop.signal,
      onResult: (result) => seen.push(result.submission),
    });
    assert.deepEqual(
      results.map((r) => r.submission),
      ["a.ex"],
    );
    assert.deepEqual(seen, ["a.ex"]);
  });

  void it("publishes only results ready before cancellation and starts no more grades", async () => {
    const runs = await explore(async (clock) => {
      const stop = new AbortController();
      const grading = Promise.withResolvers<JobResult>();
      const reading = Promise.withResolvers<string>();
      const missing = Promise.withResolvers<string>();
      const started: string[] = [];
      const published: string[] = [];
      const batch = gradeBatch({
        files: ["grading", "reading", "missing"],
        concurrency: 3,
        graders: GRADERS,
        signal: stop.signal,
        read(file) {
          if (file === "missing") return missing.promise;
          if (file === "reading") return reading.promise;
          return Promise.resolve(file);
        },
        grade(file) {
          started.push(file);
          return file === "grading" ? grading.promise : Promise.resolve(graded(file));
        },
        onResult(result) {
          published.push(result.submission);
        },
      });
      const order = await race(clock, {
        grading: () => {
          grading.resolve(graded("grading"));
        },
        reading: () => {
          reading.resolve("reading");
        },
        missing: () => {
          missing.reject(new Error("missing"));
        },
        stop: () => {
          stop.abort();
        },
      });
      const ready = order.slice(0, order.indexOf("stop"));
      assert.deepEqual(
        started,
        ready.includes("reading") ? ["grading", "reading"] : ["grading"],
        order.join(),
      );
      assert.deepEqual(published, ready, order.join());
      assert.deepEqual(
        (await batch).map((r) => r.submission),
        ["grading", "reading", "missing"].filter((file) => ready.includes(file)),
        order.join(),
      );
      assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    });
    assert.equal(runs.length, 24);
  });

  void it("bounds concurrent reads and grades and reports each input in file order", async () => {
    const submission = fc.record({
      readMs: fc.integer({ min: 0, max: 3 }),
      gradeMs: fc.integer({ min: 0, max: 3 }),
      readable: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(submission, { maxLength: 20 }),
        fc.integer({ min: 1, max: 6 }),
        fc.integer(),
        async (inputs, concurrency, seed) => {
          await simulate(seed, async (clock) => {
            const files = inputs.map((_, i) => String(i));
            const signal = new AbortController().signal;
            const ready: string[] = [];
            const published: string[] = [];
            const read: string[] = [];
            let busy = 0;
            let peak = 0;
            const wait = (ms: number) =>
              new Promise<void>((resolve) => {
                clock.after(ms, resolve);
              });
            const results = await gradeBatch({
              files,
              concurrency,
              graders: GRADERS,
              signal,
              async read(file) {
                read.push(file);
                peak = Math.max(peak, ++busy);
                const input = inputs[Number(file)];
                assert.ok(input);
                await wait(input.readMs);
                if (!input.readable) {
                  ready.push(file);
                  throw new Error("unreadable");
                }
                return "source " + file;
              },
              async grade(file, source) {
                const input = inputs[Number(file)];
                assert.ok(input?.readable);
                assert.equal(source, "source " + file);
                await wait(input.gradeMs);
                ready.push(file);
                return graded(file);
              },
              onResult(result) {
                busy--;
                published.push(result.submission);
              },
            });
            assert.equal(peak, Math.min(files.length, concurrency));
            assert.equal(busy, 0);
            assert.deepEqual(read, files);
            assert.deepEqual(published, ready);
            assert.deepEqual(
              results.map((r) => [r.submission, r.status]),
              inputs.map((input, i) => [String(i), input.readable ? "graded" : "input_error"]),
            );
            assert.equal(clock.pendingTimers, 0);
            assert.equal(getEventListeners(signal, "abort").length, 0);
          });
        },
      ),
    );
  });
});

void describe("batch shutdown", () => {
  for (const [cause, signalCode] of [
    ["pool failure alone", undefined],
    ["pool failure and SIGINT", 130],
    ["pool failure and SIGTERM", 143],
  ] as const) {
    void it(`writes one partial report and exits with ${String(signalCode ?? 1)} for ${cause}`, async () => {
      const runs = await explore(async (clock) => {
        const stop = new AbortController();
        const failure = new AbortController();
        const closed = Promise.withResolvers<undefined>();
        const first = Promise.withResolvers<JobResult>();
        const second = Promise.withResolvers<JobResult>();
        const published: string[] = [];
        const reports: string[] = [];
        const logs: string[] = [];
        let closes = 0;
        const files = ["a", "b", "ready", "pending"];
        const code = gradeAndReport(
          {
            files,
            concurrency: files.length,
            graders: GRADERS,
            read: (file) => Promise.resolve(file),
            grade(file) {
              if (file === "a") return first.promise;
              if (file === "b") return second.promise;
              if (file === "ready") return Promise.resolve(graded(file));
              return new Promise<JobResult>(() => undefined);
            },
            onResult(result) {
              published.push(result.submission);
            },
          },
          {
            stop: stop.signal,
            pool: {
              failed: failure.signal,
              close() {
                closes++;
                return closed.promise;
              },
            },
            write(json) {
              reports.push(json);
            },
            log(message) {
              logs.push(message);
            },
          },
        );
        const events: Record<string, () => void> = {
          a: () => {
            first.resolve(graded("a"));
          },
          b: () => {
            second.resolve(graded("b"));
          },
          failure: () => {
            failure.abort(new Error("teardown failed"));
          },
        };
        if (signalCode !== undefined) {
          events["signal"] = () => {
            stop.abort(signalCode);
          };
        }
        const order = await race(clock, events);
        const trace = order.join();
        const cutoff = order.findIndex((e) => e === "failure" || e === "signal");
        const ready = ["ready", ...order.slice(0, cutoff)];
        assert.deepEqual(published, ready, trace);
        assert.equal(closes, 1, trace);
        assert.deepEqual(reports, [], trace);
        closed.resolve(undefined);
        assert.equal(await code, signalCode ?? 1, trace);
        const expected = files.filter((file) => ready.includes(file)).map((file) => graded(file));
        assert.deepEqual(
          reports.map((json) => JSON.parse(json) as unknown),
          [expected],
          trace,
        );
        assert.equal(logs.length, 1);
        assert.ok(logs[0]?.includes(`${String(files.length - ready.length)} of 4`), trace);
        assert.equal(logs[0]?.includes("teardown failed"), signalCode === undefined, trace);
      });
      assert.equal(runs.length, signalCode === undefined ? 6 : 24);
    });
  }
});

void describe("report", () => {
  const result = graded("subs/alice/fib.ex", [
    test("fib(0)", {}),
    test("counter", {
      status: "failed",
      score: 1,
      maxScore: 2,
      feedback: "the count is not kept",
    }),
    test("stack", {
      status: "grader_error",
      score: 0,
      detail: "** (KeyError) key :x not found\n    hidden.exs:12: DpGrader.Script.f/1",
    }),
    test("slow", { status: "timeout", score: 0, detail: "Student VM time limit exceeded." }),
    test("stuck", { status: "grader_timeout", score: 0, detail: "Grader timed out." }),
  ]);

  void it("summarizes a submission, with partial credit and grader errors", () => {
    assert.equal(
      summary(result, { width: 20, plannedTests: 4 }),
      "subs/alice/fib.ex     graded                    2/3    1.5s  " +
        "1/5 tests passed, 1 with partial credit, 1 failed in the grader, " +
        "1 timed out in the grader",
    );
    assert.ok(needsReview(result));
  });

  void it("asks for review only when a test's outcome wasn't the submission's", () => {
    const only = (status: TestResult["status"]) =>
      needsReview(graded("s.ex", [test("t", { status, score: 0 })]));
    assert.deepEqual(
      (["failed", "timeout", "crashed", "grader_error", "grader_timeout", "error"] as const).map(
        only,
      ),
      [false, false, false, true, true, true],
    );
  });

  void it("escapes what a terminal would act on", () => {
    const nasty = graded("subs/\u001b[2Jmallory\u202e.ex", [
      test("t\u009b31m", { status: "failed", score: 0, feedback: "bad\rgood\n\u001b]0;x\u0007" }),
    ]);
    const line = summary(nasty, { width: 20, plannedTests: 1 });
    assert.ok(line.startsWith("subs/\\x1b[2Jmallory\\u202e.ex  graded"), line);
    assert.deepEqual(details(nasty), [
      "  hidden: t\\x9b31m      0/1  bad\\rgood",
      "      \\x1b]0;x\\x07",
    ]);
    const broken: JobResult = {
      ...graded("broken.ex"),
      status: "compile_error",
      compile: {
        ok: false,
        diagnostics: [{ severity: "error", message: "\u001b[31minvalid\u202e syntax\nat line 3" }],
      },
    };
    assert.match(
      summary(broken, { width: 9, plannedTests: 1 }),
      /tests run: \\x1b\[31minvalid\\u202e syntax$/,
    );
  });

  void it("says how many tests a submission that doesn't compile missed", () => {
    const broken: JobResult = {
      ...graded("broken.ex"),
      status: "compile_error",
      compile: {
        ok: false,
        diagnostics: [
          { message: "unused", severity: "warning" },
          { message: "invalid syntax\nhere", severity: "error", from: { line: 3, column: 4 } },
        ],
      },
      score: 0,
      maxScore: 14,
    };
    assert.match(
      summary(broken, { width: 9, plannedTests: 11 }),
      /compile_error .* 0\/14 .* 0 of 11 tests run: 3:5: invalid syntax$/,
    );
  });

  void it("details the tests that didn't fully pass", () => {
    assert.deepEqual(details(result), [
      "  hidden: counter      1/2  the count is not kept",
      "  hidden: stack        0/1  grader_error: ** (KeyError) key :x not found",
      "      hidden.exs:12: DpGrader.Script.f/1",
      "  hidden: slow         0/1  timeout: Student VM time limit exceeded.",
      "  hidden: stuck        0/1  grader_timeout: Grader timed out.",
    ]);
  });

  void it("shows the verdict, and why it is failed or error", () => {
    const failed: JobResult = {
      ...graded("s.ex", [
        test("gate", { status: "failed", score: 0, maxScore: 0, required: true }),
      ]),
      verdict: { kind: "failed", reasons: ['hidden: required test "gate" failed'] },
    };
    assert.match(
      summary(failed, { width: 4, plannedTests: 1 }),
      /0\/1 tests passed, verdict: failed$/,
    );
    assert.deepEqual(details(failed), [
      "  hidden: gate      0/0  ",
      '  verdict failed: hidden: required test "gate" failed',
    ]);
    assert.doesNotMatch(summary(graded("s.ex"), { width: 4, plannedTests: 0 }), /verdict/);
  });
});
