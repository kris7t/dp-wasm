import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as fc from "fast-check";

import {
  DEFAULT_ISOLATION,
  DEFAULT_LIMITS,
  type Isolation,
  type IsolationMode,
  type JobResult,
  type Limits,
  type MinScore,
  type Required,
} from "@dp-wasm/model";

import {
  abortable,
  checkPlan,
  type CompiledGrader,
  compileGraders,
  type GraderHost,
  type GraderSource,
  HostLostError,
  type JobSpec,
  LocalVmProvider,
  messagePortChannel,
  type Plan,
  type ProcessScope,
  RemoteVmProvider,
  RpcPeer,
  runJob,
  serveVmProvider,
  TeardownError,
  type TestOutcome,
  type Vm,
  type VmExit,
  vmOptions,
  type VmOptions,
  type VmOwner,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";
import type * as z from "zod";

import { bytes, FakeRuntime, type FakeTest, type GraderScript, str } from "./fake-runtime.ts";

/** Both ends of the channels here are trusted. */
const UNLIMITED = { maxIncomingRequests: Infinity };

/** Owns a VM leased directly by a test: takes it on as it is. */
function own(signal: AbortSignal = new AbortController().signal): VmOwner {
  return { signal, adopt: (vm) => vm };
}

function spec(
  source: string,
  graders: string[],
  limits: Partial<Limits> = {},
  isolation: Partial<Isolation> = {},
): JobSpec<GraderSource> {
  return {
    submission: "student.exs",
    source,
    fileName: "solution.exs",
    maxBytes: 10_000,
    runtime: "fake",
    limits: { ...DEFAULT_LIMITS, testTimeoutMs: 200, jobTimeoutMs: 5_000, ...limits },
    isolation: { ...DEFAULT_ISOLATION, ...isolation },
    graders: graders.map((name) => ({
      kind: "source" as const,
      name,
      fileName: `${name}.exs`,
      source: name,
      include: [{ fileName: "lib/common.exs", source: "" }],
    })),
  };
}

async function begin(host: GraderHost, index: number) {
  const reply = await host.beginTest({ type: "beginTest", index });
  assert.ok(reply.ok, "beginTest failed");
  return reply.testId;
}

async function call(host: GraderHost, testId: string, command: string) {
  const reply = await host.call({ type: "call", testId, payload: bytes(command) });
  return reply.outcome === "ok" ? str(reply.payload) : reply.outcome;
}

function end(host: GraderHost, testId: string, score: number, feedback?: string) {
  return endWith(host, testId, { kind: "score", score }, feedback);
}

function endWith(host: GraderHost, testId: string, outcome: TestOutcome, feedback?: string) {
  return host.endTest({
    type: "endTest",
    testId,
    outcome,
    ...(feedback === undefined ? {} : { feedback }),
  });
}

async function passTest(host: GraderHost, index: number) {
  await end(host, await begin(host, index), 1);
}

/** A test of a fake grader; `run` does the grader's part, `beginTest` included. */
function test(name: string, maxScore: number, run: FakeTest["run"]): FakeTest {
  return { name, maxScore, run };
}

function setup(graders: Record<string, GraderScript>) {
  const runtime = new FakeRuntime();
  for (const [name, script] of Object.entries(graders)) runtime.graders.set(name, script);
  const provider = new LocalVmProvider({ adapters: [runtime] });
  return { runtime, provider };
}

void describe("runJob", () => {
  void it("grades tests, each in a fresh student VM with the compiled submission loaded", async () => {
    const { runtime, provider } = setup({
      public: [
        test("echo", 2, async (host, index) => {
          const a = await begin(host, index);
          assert.equal(await call(host, a, "echo:hi"), "hi");
          assert.equal(await call(host, a, "state"), "loaded=SOURCE");
          await end(host, a, 2, "good");
        }),
        test("partial", 4, async (host, index) => {
          await end(host, await begin(host, index), 1, "meh");
        }),
      ],
      hidden: [
        test("overscored", 1, async (host, index) => {
          await end(host, await begin(host, index), 99);
        }),
      ],
    });
    const result = await runJob(
      provider,
      spec("SOURCE", ["public", "hidden"], {}, { student: "vm" }),
    );

    assert.equal(result.status, "graded");
    assert.deepEqual(result.isolation, { student: "vm", grader: "reset" });
    assert.deepEqual(result.compile, {
      ok: true,
      diagnostics: [{ severity: "warning", message: "warning" }],
    });
    assert.deepEqual(
      result.tests.map((t) => [t.grader, t.name, t.status, t.score, t.maxScore, t.calls]),
      [
        ["public", "echo", "passed", 2, 2, 2],
        ["public", "partial", "failed", 1, 4, 0],
        ["hidden", "overscored", "passed", 1, 1, 0],
      ],
    );
    assert.equal(result.score, 4);
    assert.equal(result.maxScore, 7);
    // Students: compile + 3 tests. Graders: compiling 2 graders + one VM
    // for each grader's tests.
    assert.equal(runtime.boots, 8);
    assert.equal(runtime.includes.length, 3);
    assert.ok(
      runtime.vms.every((vm) => !vm.alive),
      "all VMs are disposed",
    );
    const students = runtime.vms.filter((vm) => vm.options.role === "student");
    assert.deepEqual(
      students.map((vm) => vm.loaded),
      [undefined, "SOURCE", "SOURCE", "SOURCE"],
    );
  });

  void it("times out a test, answers its later calls with timeout, and moves on", async () => {
    const { provider } = setup({
      g: [
        test("slow", 1, async (host, index) => {
          const a = await begin(host, index);
          assert.equal(await call(host, a, "hang"), "timeout");
          assert.equal(await call(host, a, "echo:x"), "timeout");
          await end(host, a, 1);
        }),
        test("fast", 1, async (host, index) => {
          const b = await begin(host, index);
          assert.equal(await call(host, b, "echo:ok"), "ok");
          await end(host, b, 1);
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"], { testTimeoutMs: 100 }));
    assert.deepEqual(
      result.tests.map((t) => [t.name, t.status, t.score]),
      [
        ["slow", "timeout", 0],
        ["fast", "passed", 1],
      ],
    );
    assert.match(result.tests[0]?.detail ?? "", /Student VM time limit exceeded \(100 ms\)/);
  });

  void it("charges cumulative student calls and pauses the budget between calls", async () => {
    const { provider } = setup({
      g: [
        test("budget", 1, async (host, index) => {
          const t = await begin(host, index);
          assert.equal(await call(host, t, "delay:75"), "ok");
          await delay(250);
          assert.equal(await call(host, t, "delay:175"), "timeout");
          await end(host, t, 1, "observed cumulative timeout");
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.equal(result.tests[0]?.status, "timeout");
    assert.equal(result.tests[0].calls, 2);
    assert.equal(result.tests[0].feedback, "observed cumulative timeout");
  });

  void it("lets the grader lower the test timeout but not raise it", async () => {
    const { provider } = setup({
      g: [
        {
          ...test("t", 1, async (host, index) => {
            const started = performance.now();
            const a = await begin(host, index);
            await call(host, a, "hang");
            assert.ok(performance.now() - started < 1_000);
            await end(host, a, 1);
          }),
          timeoutMs: 60_000,
        },
      ],
    });
    const result = await runJob(provider, spec("S", ["g"], { testTimeoutMs: 100 }));
    assert.equal(result.tests[0]?.status, "timeout");
  });

  void it("reports crashes with the VM's output", async () => {
    const { provider } = setup({
      g: [
        test("boom", 1, async (host, index) => {
          const a = await begin(host, index);
          assert.equal(await call(host, a, "crash"), "crashed");
          assert.equal(await call(host, a, "echo:x"), "crashed");
          await end(host, a, 1);
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    const [boom] = result.tests;
    assert.equal(boom?.status, "crashed");
    assert.equal(boom.score, 0);
    assert.equal(boom.stderr, "crash report\n");
  });

  void it("reports a grader's own error, unless the host decided first", async () => {
    const graderError = "** (KeyError) key :points not found\n    hidden.exs:12";
    const { provider } = setup({
      g: [
        test("buggy", 2, async (host, index) => {
          const a = await begin(host, index);
          await endWith(host, a, { kind: "grader_error", error: graderError });
        }),
        test("after a crash", 1, async (host, index) => {
          const a = await begin(host, index);
          assert.equal(await call(host, a, "crash"), "crashed");
          await endWith(host, a, { kind: "grader_error", error: graderError });
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.tests.map((t) => [t.status, t.score, t.detail?.split("\n")[0]]),
      [
        ["grader_error", 0, "** (KeyError) key :points not found"],
        ["crashed", 0, "The VM crashed: halt."],
      ],
    );
  });

  void it("charges an oversized reply to the submission, like its output", async () => {
    const { provider } = setup({
      g: [
        test("big", 1, async (host, index) => {
          const a = await begin(host, index);
          assert.equal(await call(host, a, "big:100"), "protocol_error");
          await end(host, a, 1);
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"], { payloadBytes: 50 }));
    assert.deepEqual(
      result.tests.map((t) => [t.status, t.score, t.detail]),
      [["crashed", 0, "The reply exceeds the payload limit."]],
    );
  });

  void it("charges a reply the grader rejects to the submission, and stops its VM", async () => {
    const { provider } = setup({
      g: [
        test("forged", 1, async (host, index) => {
          const a = await begin(host, index);
          assert.equal(await call(host, a, "echo:forged"), "forged");
          assert.deepEqual(
            await host.rejectReply({ type: "rejectReply", testId: a, detail: "not a reply" }),
            { ok: true },
          );
          assert.equal(await call(host, a, "echo:later"), "protocol_error");
          await end(host, a, 1, "rejected");
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    assert.deepEqual(
      result.tests.map((t) => [t.status, t.score, t.detail, t.feedback, t.calls]),
      [["crashed", 0, "The VM sent an invalid reply: not a reply.", "rejected", 1]],
    );
  });

  void it("skips graders when compilation fails", async () => {
    let ran = false;
    const { provider } = setup({
      g: [
        test("t", 1, () => {
          ran = true;
          return Promise.resolve();
        }),
      ],
    });
    const result = await runJob(provider, spec("SYNTAX ERROR", ["g"]));
    assert.equal(result.status, "compile_error");
    assert.deepEqual(result.compile.diagnostics, [{ severity: "error", message: "syntax error" }]);
    assert.equal(result.compile.stderr, "compiler stderr\n");
    assert.equal(ran, false);
  });

  void it("times out compilation", async () => {
    const { provider } = setup({});
    const result = await runJob(provider, spec("COMPILE HANG", ["g"], { compileTimeoutMs: 50 }));
    assert.equal(result.status, "compile_error");
    assert.match(result.compile.diagnostics[0]?.message ?? "", /timed out/);
  });

  void it("rejects oversized submissions", async () => {
    const { runtime, provider } = setup({});
    const result = await runJob(provider, { ...spec("x".repeat(100), ["g"]), maxBytes: 10 });
    assert.equal(result.status, "compile_error");
    assert.equal(runtime.boots, 0);
  });

  void it("records a test its grader fails, and runs the next one", async () => {
    const { provider } = setup({
      g: [
        test("abandoned", 1, async (host, index) => {
          await begin(host, index);
          throw new Error("grader bug");
        }),
        test("never begun", 1, () => Promise.reject(new Error("another bug"))),
        test("fine", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.tests.map((t) => [t.name, t.status, t.detail]),
      [
        ["abandoned", "error", "The grader failed: Error: grader bug"],
        ["never begun", "error", "The grader failed: Error: another bug"],
        ["fine", "passed", undefined],
      ],
    );
    assert.equal(result.maxScore, 3);
  });

  void it("enforces the job deadline on graders, still recording every test", async () => {
    const stall = (name: string) =>
      test(name, 1, async (host, index) => {
        await begin(host, index);
        await new Promise(() => undefined);
      });
    const { provider } = setup({ g: [stall("grader stalled"), stall("never run")] });
    const result = await runJob(
      provider,
      spec("S", ["g"], { jobTimeoutMs: 100, testTimeoutMs: 20 }),
    );
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.tests.map((t) => [t.name, t.status, t.detail]),
      [
        ["grader stalled", "error", "Grading timed out."],
        ["never run", "error", "Grading timed out."],
      ],
    );
    assert.equal(result.maxScore, 2);
  });

  void it("reports job expiry during a student call separately from the VM budget", async () => {
    const { provider, runtime } = setup({
      g: [
        test("pending call", 1, async (host, index) => {
          await call(host, await begin(host, index), "hang");
        }),
      ],
    });
    const result = await runJob(
      provider,
      spec("S", ["g"], { jobTimeoutMs: 100, testTimeoutMs: 1_000 }),
    );
    assert.equal(result.status, "graded");
    assert.equal(result.tests[0]?.status, "error");
    assert.equal(result.tests[0].detail, "Grading timed out.");
    assert.ok((result.tests[0].studentVmMs ?? 0) > 0);
    assert.ok(runtime.vms.every((vm) => !vm.alive));
  });

  void it("applies the manifest grader deadline and reports both clocks", async () => {
    const { provider, runtime } = setup({
      g: [
        {
          ...test("longer override", 1, async (host, index) => {
            const longer = await host.beginTest({ type: "beginTest", index });
            assert.ok(longer.ok);
            assert.equal(await call(host, longer.testId, "delay:40"), "ok");
            await delay(150);
            await end(host, longer.testId, 1);
          }),
          graderTimeoutMs: 1_000,
        },
        test("default", 1, async (host, index) => {
          await begin(host, index);
          await new Promise(() => undefined);
        }),
        test("after a grader timeout", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"], { graderTimeoutMs: 100 }));
    assert.equal(result.status, "graded");
    const [longer, stalled, after] = result.tests;
    assert.equal(after?.status, "passed");
    assert.equal(longer?.status, "passed");
    assert.ok((longer.studentVmMs ?? 0) >= 30);
    assert.ok((longer.gradingWallMs ?? 0) > (longer.studentVmMs ?? 0) + 100);
    assert.equal(stalled?.status, "grader_timeout");
    assert.match(stalled.detail ?? "", /default.*100 ms/);
    assert.equal(stalled.studentVmMs, 0);
    assert.ok((stalled.gradingWallMs ?? 0) >= 100);
    assert.equal(result.studentVmMs, longer.studentVmMs);
    assert.ok((result.gradingWallMs ?? 0) >= 250);
    assert.ok(runtime.vms.every((vm) => !vm.alive));
  });

  void it("runs a grader's tests in its VM while it resets after each", async () => {
    const { provider, runtime } = setup({
      g: [
        { ...test("no reset", 1, passTest), reset: false },
        test("fresh", 1, passTest),
        test("reused", 1, passTest),
        test("stalls", 1, async (host, index) => {
          await begin(host, index);
          await new Promise(() => undefined);
        }),
        { ...test("stops after", 1, passTest), stop: true },
        test("after a stopped VM", 1, passTest),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"], { graderTimeoutMs: 100 }));
    assert.deepEqual(
      result.tests.map((t) => t.status),
      ["passed", "passed", "passed", "grader_timeout", "passed", "passed"],
    );
    const graders = runtime.vms.filter((vm) => vm.options.role === "grader");
    // Compiling the grader; "no reset"; "fresh" and "reused" and "stalls";
    // "stops after"; then a fresh VM for "after a stopped VM", whose reused
    // VM had stopped.
    assert.equal(graders.length, 5);
    assert.ok(runtime.vms.every((vm) => !vm.alive));
  });

  void it("keeps a student VM for the job's next test as its isolation allows", async () => {
    const remember = (name: string, put: string) => async (host: GraderHost, index: number) => {
      const id = await begin(host, index);
      const got = await call(host, id, "get");
      await call(host, id, `put:${put}`);
      await call(host, id, `print:${name}`);
      await end(host, id, 1, `got=${got}`);
    };
    const graders = {
      a: [test("one", 1, remember("one", "1")), test("two", 1, remember("two", "2"))],
      b: [test("three", 1, remember("three", "3"))],
    };
    const run = async (student: IsolationMode, canReset = true) => {
      const { provider, runtime } = setup(graders);
      runtime.canReset = canReset;
      const result = await runJob(provider, spec("S", ["a", "b"], {}, { student }));
      assert.deepEqual(
        result.tests.map((t) => [t.status, t.stdout]),
        [
          ["passed", "one"],
          ["passed", "two"],
          ["passed", "three"],
        ],
      );
      assert.ok(runtime.vms.every((vm) => !vm.alive));
      const students = runtime.vms.filter((vm) => vm.options.role === "student");
      return {
        got: result.tests.map((t) => t.feedback),
        // The first student VM compiles.
        vms: students.slice(1).map(({ loads, recycles, resets }) => ({ loads, recycles, resets })),
      };
    };

    assert.deepEqual(await run("vm"), {
      got: ["got=", "got=", "got="],
      vms: Array.from({ length: 3 }, () => ({ loads: 1, recycles: 0, resets: 0 })),
    });
    assert.deepEqual(await run("reset"), {
      got: ["got=", "got=", "got="],
      vms: [{ loads: 3, recycles: 3, resets: 3 }],
    });
    assert.deepEqual(await run("none"), {
      got: ["got=", "got=1", "got=2"],
      vms: [{ loads: 3, recycles: 3, resets: 0 }],
    });
    // A runtime that can't reset gets a VM for each test.
    assert.deepEqual(await run("reset", false), {
      got: ["got=", "got=", "got="],
      vms: Array.from({ length: 3 }, () => ({ loads: 1, recycles: 1, resets: 1 })),
    });
  });

  void it("never reuses a student VM after a failed or unfinished test", async () => {
    const { provider, runtime } = setup({
      g: [
        test("crashes", 1, async (host, index) => {
          const id = await begin(host, index);
          await call(host, id, "put:x");
          await call(host, id, "crash");
          await end(host, id, 1);
        }),
        test("times out", 1, async (host, index) => {
          const id = await begin(host, index);
          await call(host, id, "put:x");
          await call(host, id, "delay:1000");
          await end(host, id, 1);
        }),
        test("leaves a call running", 1, async (host, index) => {
          const id = await begin(host, index);
          await call(host, id, "put:x");
          void call(host, id, "hang");
          await end(host, id, 1);
        }),
        test("passes", 1, async (host, index) => {
          const id = await begin(host, index);
          const got = await call(host, id, "get");
          await call(host, id, "put:x");
          await end(host, id, 1, `got=${got}`);
        }),
        test("its VM stopped since", 1, async (host, index) => {
          // The VM kept from the previous test.
          runtime.vms
            .filter((vm) => vm.options.role === "student")
            .at(-1)
            ?.dispose();
          const id = await begin(host, index);
          const got = await call(host, id, "get");
          await end(host, id, 1, `got=${got}`);
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"], {}, { student: "none" }));
    assert.deepEqual(
      result.tests.map((t) => [t.status, t.feedback]),
      [
        ["crashed", undefined],
        ["timeout", undefined],
        ["passed", undefined],
        ["passed", "got="],
        ["passed", "got="],
      ],
    );
    // Compiling, then a VM for each test.
    assert.equal(runtime.vms.filter((vm) => vm.options.role === "student").length, 6);
    assert.ok(runtime.vms.every((vm) => !vm.alive));
  });

  void it("leases a fresh VM only once the last one is torn down", async () => {
    const { provider, runtime } = setup({
      g: [
        test("passes", 1, async (host, index) => {
          const id = await begin(host, index);
          await call(host, id, "put:x");
          await end(host, id, 1);
        }),
        test("its VM stopped since", 1, async (host, index) => {
          runtime.vms
            .filter((vm) => vm.options.role === "student")
            .at(-1)
            ?.dispose();
          await end(host, await begin(host, index), 1);
        }),
        test("closed while leasing", 1, async (host, index) => {
          const id = await begin(host, index);
          await call(host, id, "crash");
          await end(host, id, 1);
        }),
        test("after", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    runtime.teardownMs.student = 20;
    const result = await runJob(provider, spec("S", ["g"], {}, { student: "none" }));
    assert.deepEqual(
      result.tests.map((t) => t.status),
      ["passed", "passed", "crashed", "passed"],
    );
    assert.equal(runtime.overlapping, 0);
  });

  void it("leases a VM only once the last one, still booting, is torn down", async () => {
    const { provider, runtime } = setup({
      g: [
        {
          ...test("times out while booting", 1, async (host, index) => {
            await host.beginTest({ type: "beginTest", index });
          }),
          graderTimeoutMs: 10,
        },
        test("after", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    runtime.bootMs.student = 100;
    const result = await runJob(provider, spec("S", ["g"], {}, { student: "none" }));
    assert.deepEqual(
      result.tests.map((t) => t.status),
      ["grader_timeout", "passed"],
    );
    assert.equal(runtime.overlapping, 0);
  });

  void it("leases no VM for a test that closed while it waited for one", async () => {
    const timesOut = (name: string): FakeTest => ({
      name,
      graderTimeoutMs: 15,
      async run(host, index) {
        await host.beginTest({ type: "beginTest", index });
      },
    });
    const { provider, runtime } = setup({
      g: [
        timesOut("a"),
        timesOut("b"),
        {
          name: "c",
          graderTimeoutMs: 250,
          async run(host, index) {
            const reply = await host.beginTest({ type: "beginTest", index });
            assert.ok(reply.ok);
            await end(host, reply.testId, 1);
          },
        },
      ],
    });
    runtime.bootMs.student = 100;
    const result = await runJob(provider, spec("S", ["g"], {}, { student: "none" }));
    assert.deepEqual(
      result.tests.map((t) => t.status),
      ["grader_timeout", "grader_timeout", "passed"],
    );
    // "b" gave up on its VM, whatever was left of it, before "c" got one.
    assert.equal(runtime.overlapping, 0);
  });

  void it("finishes a job once a VM still booting for it is torn down", async () => {
    const { provider, runtime } = setup({
      g: [
        {
          name: "times out",
          graderTimeoutMs: 15,
          async run(host, index) {
            await host.beginTest({ type: "beginTest", index });
          },
        },
      ],
    });
    runtime.bootMs.student = 100;
    const result = await runJob(provider, spec("S", ["g"]));
    assert.deepEqual(
      result.tests.map((t) => t.status),
      ["grader_timeout"],
    );
    assert.equal(runtime.booting, 0);
    assert.ok(runtime.vms.every((vm) => vm.torndown));
  });

  void it("finishes a job past its deadline once a VM still booting for it is torn down", async () => {
    const { provider, runtime } = setup({ g: [] });
    runtime.bootMs.student = 200;
    const result = await runJob(provider, spec("S", ["g"], { jobTimeoutMs: 100 }));
    assert.equal(result.status, "infrastructure_error");
    assert.equal(runtime.booting, 0);
    assert.ok(runtime.vms.every((vm) => vm.torndown));
  });

  void it("fails a job whose VM, abandoned while it booted, can't be torn down", async () => {
    const { provider, runtime } = setup({
      g: [
        {
          name: "times out",
          graderTimeoutMs: 15,
          async run(host, index) {
            await host.beginTest({ type: "beginTest", index });
          },
        },
      ],
    });
    runtime.bootMs.student = 100;
    // Not the VM that compiles the submission, but the one for the test.
    runtime.failTeardown = (role, index) => role === "student" && index === 1;
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.match(result.error ?? "", /what the VM ran may remain/);
  });

  void it("grades no more once a VM of the job can't be torn down", async () => {
    const { provider, runtime } = setup({ g: [test("a", 1, passTest), test("b", 1, passTest)] });
    // The VM that compiles the submission.
    runtime.failTeardown = (role, index) => role === "student" && index === 0;
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.match(result.error ?? "", /what the VM ran may remain/);
    assert.ok(result.tests.every((t) => t.status !== "passed"));
    assert.equal(result.score, 0);
    // Nothing booted after it.
    assert.equal(runtime.vms.filter((vm) => vm.options.role === "student").length, 1);
  });

  void it("runs no more tests in a kept grader VM once a VM of the job can't be torn down", async () => {
    let begun = false;
    const { provider, runtime } = setup({
      g: [
        test("a", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
        test("b", 1, async (host, index) => {
          begun = true;
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    // The first test's student VM; its grader VM is kept for the second.
    runtime.failTeardown = (role, index) => role === "student" && index === 1;
    const result = await runJob(provider, spec("S", ["g"], {}, { student: "vm", grader: "reset" }));
    assert.equal(result.status, "infrastructure_error");
    assert.equal(begun, false);
  });

  void it("reports a VM a host can't confirm tearing down as unconfirmed", async () => {
    const { provider, runtime } = setup({ g: [] });
    runtime.failTeardown = () => true;
    const { port1, port2 } = new MessageChannel();
    serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), provider);
    const remote = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
    const vm = await remote.lease("fake", vmOptions("student", DEFAULT_LIMITS), own());
    vm.dispose();
    assert.equal((await vm.exited).reason, "unconfirmed");
  });

  void it("fails a job whose last kept grader VM its host can't confirm tearing down", async () => {
    const { provider: local, runtime } = setup({
      g: [
        test("a", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    // Not the VM that compiles the grader, but the one kept after its test:
    // its host reports that, then closes its channel.
    runtime.failTeardown = (role, index) => role === "grader" && index === 1;
    const { port1, port2 } = new MessageChannel();
    serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), local);
    const remote = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
    const result = await runJob(remote, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.equal(result.retried, undefined);
    assert.match(result.error ?? "", /what the VM ran may remain/);
  });

  void it("disposes of a VM a host was leasing when its channel closed", async () => {
    const { provider: local, runtime } = setup({ g: [] });
    const { port1, port2 } = new MessageChannel();
    serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), local);
    const remote = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
    const options = vmOptions("student", DEFAULT_LIMITS);
    // The first VM's teardown fails, so the host process closes its channel.
    runtime.failTeardown = (_role, index) => index === 0;
    const first = await remote.lease("fake", options, own());
    runtime.bootMs.student = 50;
    const second = remote.lease("fake", options, own());
    first.dispose();
    await assert.rejects(second, HostLostError);
    await delay(100);
    assert.equal(runtime.booting, 0);
    assert.ok(runtime.vms.every((vm) => vm.torndown));
  });

  void it("fails a job whose last kept grader VM can't be torn down", async () => {
    const { provider, runtime } = setup({
      g: [
        test("a", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    // Not the VM that compiles the grader, but the one kept after its test.
    runtime.failTeardown = (role, index) => role === "grader" && index === 1;
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.match(result.error ?? "", /what the VM ran may remain/);
  });

  void it("records a grader VM's failed teardown as an infrastructure error", async () => {
    const { provider, runtime } = setup({
      g: [
        {
          name: "times out",
          graderTimeoutMs: 20,
          async run(host, index) {
            const reply = await host.beginTest({ type: "beginTest", index });
            assert.ok(reply.ok);
            await call(host, reply.testId, "hang");
          },
        },
      ],
    });
    // The student VM is still being torn down when the grader VM's teardown fails.
    runtime.teardownMs.student = 50;
    // Not the VM that compiles the grader, but that of its test.
    runtime.failTeardown = (role, index) => role === "grader" && index === 1;
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.match(result.error ?? "", /what the VM ran may remain/);
  });

  void it("runs a grader's tests as its isolation allows", async () => {
    const run = async (grader: IsolationMode) => {
      const { provider, runtime } = setup({
        g: [test("a", 1, passTest), test("b", 1, passTest), test("c", 1, passTest)],
      });
      const result = await runJob(provider, spec("S", ["g"], {}, { grader }));
      assert.ok(result.tests.every((t) => t.status === "passed"));
      // The first grader VM compiles the grader.
      return runtime.vms
        .filter((vm) => vm.options.role === "grader")
        .slice(1)
        .map(({ recycles, resets }) => ({ recycles, resets }));
    };
    assert.deepEqual(await run("vm"), [
      { recycles: 0, resets: 0 },
      { recycles: 0, resets: 0 },
      { recycles: 0, resets: 0 },
    ]);
    assert.deepEqual(await run("reset"), [{ recycles: 3, resets: 3 }]);
    assert.deepEqual(await run("none"), [{ recycles: 3, resets: 0 }]);
  });

  void it("gives each VM a host process of its own with process isolation", async () => {
    const check = (name: string) => async (host: GraderHost, index: number) => {
      const id = await begin(host, index);
      const loaded = await call(host, id, "state");
      const got = await call(host, id, "get");
      await call(host, id, `put:${name}`);
      await end(host, id, 1, `${loaded} got=${got}`);
    };
    const graders = {
      a: [test("one", 1, check("one")), test("two", 1, check("two"))],
      b: [test("three", 1, check("three"))],
    };
    const run = async (isolation: Partial<Isolation>) => {
      const { provider, runtime } = setup(graders);
      const processes = new SimulatedProcesses(provider);
      const result = await runJob(processes, spec("S", ["a", "b"], {}, isolation));
      assert.deepEqual(
        result.tests.map((t) => [t.status, t.feedback]),
        [
          ["passed", "loaded=S got="],
          ["passed", "loaded=S got="],
          ["passed", "loaded=S got="],
        ],
      );
      assert.ok(runtime.vms.every((vm) => !vm.alive));
      assert.ok(processes.started.every((process) => !process.alive));
      return processes.started.map(({ role, vms }) => `${role}:${String(vms)}`).sort();
    };

    // Compiling the submission and each grader, and each test, in a process of its own.
    assert.deepEqual(await run({ student: "process", grader: "process" }), [
      ...Array.from({ length: 5 }, () => "grader:1"),
      ...Array.from({ length: 4 }, () => "student:1"),
    ]);
    // Each role as its isolation says: compiling the two graders, then a VM for each.
    assert.deepEqual(await run({ student: "process", grader: "reset" }), [
      "grader:4",
      ...Array.from({ length: 4 }, () => "student:1"),
    ]);
  });

  void it("refuses process isolation on a provider without host processes", async () => {
    const { provider, runtime } = setup({ g: [] });
    const result = await runJob(provider, spec("S", ["g"], {}, { student: "process" }));
    assert.equal(result.status, "infrastructure_error");
    assert.match(result.error ?? "", /process isolation needs a provider/);
    assert.equal(runtime.boots, 0);
  });

  void it("never reuses a grader VM after the grader failed or left its test open", async () => {
    const run = async (grader: IsolationMode) => {
      const { provider, runtime } = setup({
        g: [
          test("fails", 1, async (host, index) => {
            const id = await begin(host, index);
            await endWith(host, id, { kind: "grader_error", error: "boom" });
          }),
          test("after a failure", 1, passTest),
          test("left open", 1, async (host, index) => {
            await begin(host, index);
          }),
          test("after an open test", 1, passTest),
        ],
      });
      const result = await runJob(provider, spec("S", ["g"], {}, { grader }));
      assert.deepEqual(
        result.tests.map((t) => t.status),
        ["grader_error", "passed", "error", "passed"],
      );
      // Compiling the grader; "fails"; "after a failure" and "left open";
      // "after an open test".
      assert.equal(runtime.vms.filter((vm) => vm.options.role === "grader").length, 4);
      assert.ok(runtime.vms.every((vm) => !vm.alive));
    };
    await run("reset");
    await run("none");
  });

  void it("rejects protocol misuse by the grader", async () => {
    const { provider } = setup({
      g: [
        test("a", 1, async (host, index) => {
          assert.equal(await call(host, "nope", "echo:x"), "invalid");
          const other = await host.beginTest({ type: "beginTest", index: index + 1 });
          assert.deepEqual(other, { ok: false, error: "expected test index 0" });
          const a = await begin(host, index);
          const second = await host.beginTest({ type: "beginTest", index });
          assert.equal(second.ok, false);
          assert.deepEqual(await end(host, "nope", 1), { ok: false, error: "no such open test" });
          await end(host, a, 1);
        }),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    assert.equal(result.tests[0]?.status, "passed");
  });
});

void describe("compileGraders", () => {
  void it("shares only byte-identical modules while preserving every grader's include order", async () => {
    const files = fc.array(fc.constantFrom("aa", "ab", "ba", "🌻", "ő", "longer"), {
      maxLength: 8,
    });
    await fc.assert(
      fc.asyncProperty(files, files, async (left, right) => {
        const { runtime, provider } = setup({
          a: [test("t", 1, passTest)],
          b: [test("t", 1, passTest)],
        });
        runtime.splitIncludes = true;
        const job = spec("S", ["a", "b"]);
        const inputs = [
          ["aa", "ab", ...left],
          [...right, "ab", "aa"],
        ];
        for (const [i, grader] of job.graders.entries()) {
          grader.include = (inputs[i] ?? []).map((source, j) => ({ fileName: String(j), source }));
        }
        const compiled = await compileGraders(provider, "fake", job.graders, job.limits);
        const seen = new Map<string, Uint8Array>();
        for (const [i, grader] of compiled.entries()) {
          assert.ok(grader.modules && Object.isFrozen(grader.modules));
          assert.deepEqual(grader.modules.map(str), inputs[i]);
          for (const part of grader.modules) {
            const key = str(part);
            if (seen.has(key)) assert.equal(part, seen.get(key));
            seen.set(key, part);
          }
        }
        await provider.close();
      }),
      { numRuns: 40 },
    );
  });

  void it("charges shared modules to each grader, including when built in a job", async () => {
    const { runtime, provider } = setup({
      a: [test("t", 1, passTest)],
      b: [test("t", 1, passTest)],
    });
    runtime.splitIncludes = true;
    const job = spec("S", ["a", "b"]);
    const shared = { fileName: "common", source: "🌻" };
    const extra = { fileName: "extra", source: "x" };
    const [a, b] = job.graders;
    assert.ok(a && b);
    a.include = [shared];
    b.include = [shared, extra];
    const [, second] = await compileGraders(provider, "fake", job.graders, job.limits);
    assert.ok(second);
    const size = second.artifact.byteLength + bytes(shared.source + extra.source).length;
    await compileGraders(provider, "fake", job.graders, {
      ...job.limits,
      graderArtifactBytes: size,
    });
    const limits = { ...job.limits, graderArtifactBytes: size - 1 };
    await assert.rejects(
      compileGraders(provider, "fake", job.graders, limits),
      /grader b does not compile: the compiled grader is .*above the limit/,
    );
    const result = await runJob(provider, { ...job, limits });
    assert.equal(result.status, "grader_error");
    assert.match(result.error ?? "", /the compiled grader is .*above the limit/);
  });

  void it("refuses a compiled grader above the limit, whatever the runtime let through", async () => {
    const { provider } = setup({
      g: [
        test("t", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    // The fake runtime's artifacts are some 60 bytes, and it doesn't check the limit.
    const job = spec("S", ["g"], { graderArtifactBytes: 10 });
    await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), {
      message:
        /^grader g does not compile: the compiled grader is \d+ bytes, above the limit of 10$/,
    });
    // Compiled in the job, it is the job's grader error.
    const result = await runJob(provider, job);
    assert.equal(result.status, "grader_error");
    assert.match(result.error ?? "", /the compiled grader is \d+ bytes, above the limit of 10/);
  });

  void it("fails if a grader's VM can't be torn down", async () => {
    const { provider, runtime } = setup({
      g: [
        test("t", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    runtime.failTeardown = (role) => role === "grader";
    const job = spec("S", ["g"]);
    await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), TeardownError);
  });

  void it("fails if a grader VM's host can't confirm tearing it down", async () => {
    const { provider: local, runtime } = setup({
      g: [
        test("t", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    runtime.failTeardown = (role) => role === "grader";
    const { port1, port2 } = new MessageChannel();
    serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), local);
    const remote = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
    const job = spec("S", ["g"]);
    await assert.rejects(compileGraders(remote, "fake", job.graders, job.limits), TeardownError);
  });

  void it("fails if the job its grader was compiled in can't be released", async () => {
    const { provider: local } = setup({
      g: [
        test("t", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    const provider: VmProvider = {
      lease: () => Promise.reject(new Error("leases through forJob")),
      forJob: () => ({
        lease: (runtime, options, signal) => local.lease(runtime, options, signal),
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- what any rejection means is tested
        close: () => Promise.reject(),
      }),
      close: () => Promise.resolve(),
    };
    const job = spec("S", ["g"]);
    await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), {
      message: /couldn't be released/,
    });
  });

  void it("fails with a job that can't be released over a lost host", async () => {
    const { provider: local } = setup({
      g: [
        test("t", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    // Its one VM's host is lost, and its job's VMs can't be released.
    const provider: VmProvider = {
      lease: () => Promise.reject(new Error("leases through forJob")),
      forJob: () => ({
        lease: (runtime, options, owner) =>
          local.lease(runtime, options, {
            signal: owner.signal,
            adopt: (vm) => owner.adopt(lostVm(vm)),
          }),
        close: () => Promise.reject(new TeardownError("remains")),
      }),
      close: () => Promise.resolve(),
    };
    const job = spec("S", ["g"]);
    await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), TeardownError);
  });

  void it("compiles each grader once, and jobs only load the result", async () => {
    const { runtime, provider } = setup({
      g: [
        test("t", 1, async (host, index) => {
          await end(host, await begin(host, index), 1);
        }),
      ],
    });
    const job = spec("S", ["g"]);
    const graders = await compileGraders(provider, "fake", job.graders, job.limits);
    assert.equal(runtime.graderBuilds, 1);
    for (let i = 0; i < 2; i++) {
      const result = await runJob(provider, { ...job, graders });
      assert.equal(result.status, "graded");
    }
    assert.equal(runtime.graderBuilds, 1);
    assert.deepEqual(runtime.includes, [["lib/common.exs"], ["lib/common.exs"]]);
  });

  void it("scores a job out of the compiled graders' points, whatever ran", async () => {
    const { provider } = setup({
      a: [
        test("one", 2, async (host, index) =>
          end(host, await begin(host, index), 2).then(() => undefined),
        ),
      ],
      b: [
        test("two", 3, async (host, index) =>
          end(host, await begin(host, index), 0).then(() => undefined),
        ),
      ],
    });
    const job = spec("S", ["a", "b"]);
    const graders = await compileGraders(provider, "fake", job.graders, job.limits);
    const broken = await runJob(provider, { ...job, source: "SYNTAX ERROR", graders });
    assert.deepEqual([broken.status, broken.score, broken.maxScore], ["compile_error", 0, 5]);
    const graded = await runJob(provider, { ...job, graders });
    assert.deepEqual([graded.status, graded.score, graded.maxScore], ["graded", 2, 5]);
    // Only the graders selected count.
    const one = await runJob(provider, {
      ...job,
      source: "SYNTAX ERROR",
      graders: graders.slice(1),
    });
    assert.equal(one.maxScore, 3);
  });

  void it("reports a grader that doesn't compile, before any job", async () => {
    const { provider } = setup({});
    const job = spec("S", ["GRADER ERROR"]);
    await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), {
      message: "grader GRADER ERROR does not compile: line 1: syntax error",
    });
  });

  void it("refuses a plan its grader couldn't begin, e.g. a negative maximum score", async () => {
    const { provider } = setup({
      g: [test("fine", 2, () => Promise.resolve()), test("typo", -1, () => Promise.resolve())],
    });
    const job = spec("S", ["g"]);
    await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), {
      message: /^grader g does not compile: test "typo" is invalid: .*maxScore/s,
    });
    const result = await runJob(provider, job);
    assert.equal(result.status, "grader_error");
    assert.match(result.error ?? "", /test "typo" is invalid/);
    assert.equal(result.maxScore, 0);
  });

  void it("lets a job compile a grader that wasn't compiled ahead", async () => {
    const { runtime, provider } = setup({});
    const result = await runJob(provider, spec("S", ["GRADER ERROR"]));
    assert.equal(result.status, "grader_error");
    assert.equal(result.error, "GRADER ERROR: compiling the grader failed: line 1: syntax error");
    assert.equal(runtime.graderBuilds, 1);
  });
});

void describe("LocalVmProvider", () => {
  void it("boots a VM for each lease, and none ahead", async () => {
    const { runtime, provider } = setup({});
    const options = {
      role: "student",
      memoryBytes: 1,
      outputBytes: 1,
      payloadBytes: 1,
      artifactBytes: 1,
    } as const;
    const vm = await provider.lease("fake", options, own());
    assert.equal(runtime.boots, 1);
    vm.dispose();
    await provider.lease("fake", options, own());
    assert.equal(runtime.boots, 2);
    await provider.close();
    await assert.rejects(provider.lease("fake", options, own()), /provider is closed/);
    await assert.rejects(setup({}).provider.lease("nope", options, own()), /unknown runtime: nope/);
  });
});

void describe("RemoteVmProvider", () => {
  void it("runs jobs on a provider across a channel", async () => {
    const { provider: local } = setup({
      g: [
        test("remote", 1, async (host, index) => {
          const a = await begin(host, index);
          assert.equal(await call(host, a, "echo:over the wire"), "over the wire");
          await end(host, a, 1);
        }),
        test("slow", 1, async (host, index) => {
          const b = await begin(host, index);
          await call(host, b, "print:before timeout");
          assert.equal(await call(host, b, "hang"), "timeout");
          await end(host, b, 1);
        }),
      ],
    });
    const { port1, port2 } = new MessageChannel();
    serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), local);
    const remote: VmProvider = new RemoteVmProvider(
      new RpcPeer(messagePortChannel(port2), UNLIMITED),
    );

    const result: JobResult = await runJob(remote, spec("S", ["g"], { testTimeoutMs: 100 }));
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.tests.map((t) => [t.name, t.status]),
      [
        ["remote", "passed"],
        ["slow", "timeout"],
      ],
    );
    assert.equal(result.tests[1]?.stdout, "before timeout");
    await remote.close();
    port1.close();
  });

  void it("keeps compiled artifacts on the serving side", async () => {
    const remote = (provider: VmProvider) => {
      const { port1, port2 } = new MessageChannel();
      serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), provider);
      return new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
    };
    const options = {
      role: "student",
      memoryBytes: 1,
      outputBytes: 1,
      payloadBytes: 1,
      artifactBytes: 1,
    } as const;
    const first = remote(setup({}).provider);
    const second = remote(setup({}).provider);

    const compiler = await first.lease("fake", options, own());
    const compiled = await compiler.compile("SOURCE", "solution.exs", 1_000);
    assert.ok(compiled.ok && compiled.value.ok);
    const { artifact } = compiled.value;
    assert.ok(!(artifact instanceof Uint8Array), "the bytes stay with the serving side");
    assert.equal(artifact.byteLength, "SOURCE".length);

    const loader = await first.lease("fake", options, own());
    assert.deepEqual(await loader.load(artifact, 1_000, 100), { ok: true, value: undefined });
    const state = await loader.call(bytes("state"));
    assert.ok(state.ok);
    assert.equal(str(state.value), "loaded=SOURCE");
    const stranger = await second.lease("fake", options, own());
    const foreign = await stranger.load(artifact, 1_000, 100);
    assert.equal(foreign.ok, false);
    await first.close();
    await second.close();
  });

  void it("exports compiled artifacts when asked, which any VM of the runtime loads", async () => {
    const remote = (provider: VmProvider, exportArtifacts: boolean) => {
      const { port1, port2 } = new MessageChannel();
      serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), provider);
      const peer = new RpcPeer(messagePortChannel(port2), UNLIMITED);
      return new RemoteVmProvider(peer, { exportArtifacts });
    };
    const options = {
      role: "student",
      memoryBytes: 1,
      outputBytes: 1,
      payloadBytes: 1,
      artifactBytes: 1,
    } as const;
    const first = remote(setup({}).provider, true);
    const second = remote(setup({}).provider, false);

    const compiler = await first.lease("fake", options, own());
    const compiled = await compiler.compile("SOURCE", "solution.exs", 1_000);
    assert.ok(compiled.ok && compiled.value.ok);
    const { artifact } = compiled.value;
    assert.ok(artifact instanceof Uint8Array);
    assert.equal(str(artifact), "SOURCE");
    await first.close();

    const loader = await second.lease("fake", options, own());
    assert.deepEqual(await loader.load(artifact, 1_000, 100), { ok: true, value: undefined });
    const state = await loader.call(bytes("state"));
    assert.ok(state.ok);
    assert.equal(str(state.value), "loaded=SOURCE");
    await second.close();
  });

  void it("reports VMs as lost with their host when the channel closes", async () => {
    const { provider: local } = setup({});
    const { port1, port2 } = new MessageChannel();
    const serverPeer = new RpcPeer(messagePortChannel(port1), UNLIMITED);
    serveVmProvider(serverPeer, local);
    const remote = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));

    const vm = await remote.lease(
      "fake",
      {
        role: "student",
        memoryBytes: 1,
        outputBytes: 1,
        payloadBytes: 1,
        artifactBytes: 1,
      },
      own(),
    );
    remote.lose("killed for testing");
    await remote.close();
    const exit = await vm.exited;
    assert.deepEqual(exit, { reason: "host_lost", detail: "killed for testing" });
    const outcome = await vm.call(bytes("echo:x"));
    assert.deepEqual(outcome, {
      ok: false,
      failure: { kind: "host_lost", detail: "killed for testing" },
    });
    await assert.rejects(
      remote.lease(
        "fake",
        {
          role: "student",
          memoryBytes: 1,
          outputBytes: 1,
          payloadBytes: 1,
          artifactBytes: 1,
        },
        own(),
      ),
      HostLostError,
    );
    serverPeer.close();
  });
});

type Trouble = "lose" | "stall" | "refuse" | undefined;

/** A VM whose host process is gone: every operation fails with `host_lost`. */
function lostVm(vm: Vm): Vm {
  const failure = { ok: false, failure: { kind: "host_lost", detail: "host died" } } as const;
  vm.dispose();
  return {
    runtime: vm.runtime,
    exited: Promise.resolve({ reason: "host_lost", detail: "host died" }),
    compile: () => Promise.resolve(failure),
    load: () => Promise.resolve(failure),
    call: () => Promise.resolve(failure),
    compileGrader: () => Promise.resolve(failure),
    runGrader: () => Promise.resolve(failure),
    recycle: () => Promise.resolve(failure),
    dispose: () => undefined,
  };
}

/** `vm`, exiting as `exited` says. */
function withExited(vm: Vm, exited: Promise<VmExit>): Vm {
  return {
    runtime: vm.runtime,
    exited,
    compile: vm.compile.bind(vm),
    load: vm.load.bind(vm),
    call: vm.call.bind(vm),
    compileGrader: vm.compileGrader.bind(vm),
    runGrader: vm.runGrader.bind(vm),
    recycle: vm.recycle.bind(vm),
    dispose: vm.dispose.bind(vm),
  };
}

/** Wraps a provider; `trouble` decides, per lease, whether its host is lost, stalls or refuses. */
class TroubledProvider implements VmProvider {
  leases: VmOptions["role"][] = [];
  readonly #inner: VmProvider;
  readonly #trouble: (lease: number, options: VmOptions) => Trouble;

  constructor(inner: VmProvider, trouble: (lease: number, options: VmOptions) => Trouble) {
    this.#inner = inner;
    this.#trouble = trouble;
  }

  lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    this.leases.push(options.role);
    const trouble = this.#trouble(this.leases.length, options);
    if (trouble === "stall") return abortable(new Promise<Vm>(() => undefined), owner.signal);
    if (trouble === "refuse") {
      return Promise.reject(new HostLostError({ [options.role]: "no VM in time" }));
    }
    if (trouble !== "lose") return this.#inner.lease(runtime, options, owner);
    return this.#inner.lease(runtime, options, {
      signal: owner.signal,
      adopt: (vm) => owner.adopt(lostVm(vm)),
    });
  }

  close(): Promise<void> {
    return this.#inner.close();
  }
}

/** Hands out the given providers, one per job attempt, and records which were closed. */
class JobProviders implements VmProvider {
  readonly closed: VmProvider[] = [];
  readonly #providers: VmProvider[];

  constructor(...providers: VmProvider[]) {
    this.#providers = providers;
  }

  get attempts(): number {
    return this.closed.length;
  }

  forJob(): VmProvider {
    const provider = this.#providers.shift();
    if (provider === undefined) throw new Error("no more job attempts expected");
    return {
      lease: (runtime, options, signal) => provider.lease(runtime, options, signal),
      close: () => {
        this.closed.push(provider);
        return provider.close();
      },
    };
  }

  lease(): Promise<Vm> {
    return Promise.reject(new Error("jobs lease through forJob"));
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Runs VMs in simulated host processes: providers served across channels, one
 * per role for the job or one per VM, as `forJob` is asked. A VM with a
 * process of its own reports its exit once the process is gone.
 */
class SimulatedProcesses implements VmProvider {
  readonly started: { role: VmRole; vms: number; alive: boolean }[] = [];
  readonly #local: VmProvider;

  constructor(local: VmProvider) {
    this.#local = local;
  }

  forJob(scopes: Partial<Record<VmRole, ProcessScope>> = {}): VmProvider {
    const shared = new Map<VmRole, ReturnType<typeof this.start>>();
    const own: ReturnType<typeof this.start>[] = [];
    return {
      lease: (runtime, options, owner) => {
        const { role } = options;
        if ((scopes[role] ?? "job") === "job") {
          const host = shared.get(role) ?? this.start(role, false);
          shared.set(role, host);
          host.process.vms++;
          return host.remote.lease(runtime, options, owner);
        }
        assert.ok(
          own.every((host) => !host.process.alive || host.process.role !== role),
          "a VM with a process of its own is leased once the previous one is gone",
        );
        const host = this.start(role, true);
        own.push(host);
        host.process.vms++;
        // Its VM ends once its process is gone.
        return host.remote.lease(runtime, options, {
          signal: owner.signal,
          adopt: (vm) =>
            owner.adopt(
              withExited(
                vm,
                vm.exited.then(async (exit) => {
                  await host.stop();
                  return exit;
                }),
              ),
            ),
        });
      },
      close: async () => {
        for (const host of [...shared.values(), ...own]) await host.stop();
      },
    };
  }

  start(role: VmRole, exportArtifacts: boolean) {
    const { port1, port2 } = new MessageChannel();
    serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), this.#local);
    const remote = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED), {
      exportArtifacts,
    });
    const process = { role, vms: 0, alive: true };
    this.started.push(process);
    const stop = async () => {
      process.alive = false;
      await remote.close();
      port1.close();
    };
    return { remote, process, stop };
  }

  lease(): Promise<Vm> {
    return Promise.reject(new Error("jobs lease through forJob"));
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

void describe("runJob after losing a host process", () => {
  const graders = {
    g: [
      test("echo", 1, async (host: GraderHost, index: number) => {
        const a = await begin(host, index);
        assert.equal(await call(host, a, "echo:hi"), "hi");
        await end(host, a, 1);
      }),
    ],
  };
  /** A job attempt whose `lease`th lease, by `trouble`, goes wrong. */
  const troubled = (trouble: (lease: number, options: VmOptions) => Trouble) =>
    new TroubledProvider(setup(graders).provider, trouble);
  const fine = () => setup(graders).provider;

  void it("uses VMs for one job, and closes them after it", async () => {
    const jobs = new JobProviders(fine());
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.equal(jobs.attempts, 1);
  });

  void it("fails a graded job whose VMs couldn't be released", async () => {
    const provider = fine();
    const unreleased: VmProvider = {
      lease: (runtime, options, signal) => provider.lease(runtime, options, signal),
      close: () => Promise.reject(new TeardownError("the sandbox host process may still run")),
    };
    const jobs = new JobProviders(unreleased);
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.equal(
      result.error,
      "The job's VMs couldn't be torn down: what the job's VMs held couldn't be released: the sandbox host process may still run.",
    );
    assert.equal(result.retried, undefined);
    assert.equal(jobs.attempts, 1);
  });

  void it("grades the job again when a student VM's host is lost", async () => {
    // Leases: 1 compiles, 2 compiles the grader, 3 runs its test, 4 is its student VM.
    const jobs = new JobProviders(
      troubled((lease) => (lease === 4 ? "lose" : undefined)),
      fine(),
    );
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.equal(result.score, 1);
    assert.equal(result.retried, "the sandbox host process (host died)");
    assert.equal(jobs.attempts, 2);
  });

  void it("neither publishes nor grades again a job whose release rejected", async () => {
    for (const reason of [undefined, new HostLostError({ student: "gone" })]) {
      const provider = fine();
      const unreleased: VmProvider = {
        lease: (runtime, options, signal) => provider.lease(runtime, options, signal),
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- what any rejection means is tested
        close: () => Promise.reject(reason),
      };
      const jobs = new JobProviders(unreleased, fine());
      const result = await runJob(jobs, spec("S", ["g"]));
      assert.equal(result.status, "infrastructure_error");
      assert.equal(result.retried, undefined);
      assert.equal(jobs.attempts, 1);
    }
  });

  void it("grades a job again after a lost host only once its VMs are released", async () => {
    // As above, but closing the job's VMs fails.
    const lost = troubled((lease) => (lease === 4 ? "lose" : undefined));
    const unreleased: VmProvider = {
      lease: (runtime, options, signal) => lost.lease(runtime, options, signal),
      close: () => Promise.reject(new Error("not released")),
    };
    const jobs = new JobProviders(unreleased, fine());
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.equal(
      result.error,
      "The job's VMs couldn't be torn down: what the job's VMs held couldn't be released: not released.",
    );
    assert.equal(result.retried, undefined);
    assert.equal(jobs.attempts, 1);
  });

  void it("does not turn a host lost during compilation into a compile error", async () => {
    const jobs = new JobProviders(
      troubled((lease) => (lease === 1 ? "lose" : undefined)),
      fine(),
    );
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.equal(result.retried, "the sandbox host process (host died)");
  });

  void it("abandons the grader when its own host is lost", async () => {
    const jobs = new JobProviders(
      troubled((_lease, options) => (options.role === "grader" ? "lose" : undefined)),
      fine(),
    );
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.equal(result.retried, "the grader host process (host died)");
  });

  void it("reports losing a host again as an infrastructure error", async () => {
    const lose = (lease: number) => (lease === 3 ? "lose" : undefined);
    const jobs = new JobProviders(troubled(lose), troubled(lose));
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.equal(
      result.error,
      "Lost a host process twice, the second time the grader host process (host died).",
    );
    assert.equal(result.retried, "the grader host process (host died)");
    assert.equal(jobs.attempts, 2);
  });

  void it("records the test whose grader VM couldn't be leased if its host is lost again", async () => {
    const refuse = (lease: number) => (lease === 3 ? "refuse" : undefined);
    const jobs = new JobProviders(troubled(refuse), troubled(refuse));
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "infrastructure_error");
    assert.deepEqual(
      result.tests.map((t) => [t.name, t.status, t.detail]),
      [["echo", "error", "The grader host process was lost."]],
    );
  });

  void it("names each lost host process", () => {
    const error = new HostLostError({ grader: "out of memory", student: "host died" });
    assert.equal(
      error.message,
      "the grader host process (out of memory) and the sandbox host process (host died)",
    );
  });

  void it("records every planned test when a host is lost again", async () => {
    const scripts = {
      a: [test("a1", 1, passTest), test("a2", 1, passTest)],
      b: [test("b1", 1, passTest)],
    };
    const job = spec("S", ["a", "b"]);
    const graders = await compileGraders(setup(scripts).provider, "fake", job.graders, job.limits);
    // Leases: 1 compiles, 2 runs a1, 3 is its student VM.
    const lose = (lease: number) => (lease === 3 ? "lose" : undefined);
    const attempt = () => new TroubledProvider(setup(scripts).provider, lose);
    const result = await runJob(new JobProviders(attempt(), attempt()), { ...job, graders });
    assert.equal(result.status, "infrastructure_error");
    assert.deepEqual(
      result.tests.map((t) => [t.grader, t.name, t.status, t.detail]),
      [
        ["a", "a1", "error", "The sandbox host process was lost."],
        ["a", "a2", "error", "Grading stopped before this test."],
        ["b", "b1", "error", "Grading stopped before this test."],
      ],
    );
    assert.equal(result.maxScore, 3);
  });

  void it("records a test once when its grader's host is lost while its student VM stops", async () => {
    let loseGrader = (): void => undefined;
    const scripts = {
      g: [
        test("t", 1, async (host: GraderHost, index: number) => {
          const t = await begin(host, index);
          assert.equal(await call(host, t, "echo:hi"), "hi");
          loseGrader();
          // The host is gone: the grader never ends the test.
          await new Promise(() => undefined);
        }),
      ],
    };
    const job = spec("S", ["g"]);
    const graders = await compileGraders(setup(scripts).provider, "fake", job.graders, job.limits);
    /** Grader VMs whose host can be lost, and student VMs slow to stop, so that recording waits. */
    const attempt = (): VmProvider => {
      const inner = setup(scripts).provider;
      return {
        lease: (runtime, options, owner) => {
          const wrap = (vm: Vm): Vm => {
            if (options.role === "student") {
              return withExited(
                vm,
                vm.exited.then(async (exit) => delay(50, exit)),
              );
            }
            const lost = Promise.withResolvers<VmExit>();
            loseGrader = () => {
              lost.resolve({ reason: "host_lost", detail: "host died" });
            };
            return withExited(vm, Promise.race([vm.exited, lost.promise]));
          };
          return inner.lease(runtime, options, {
            signal: owner.signal,
            adopt: (vm) => owner.adopt(wrap(vm)),
          });
        },
        close: () => inner.close(),
      };
    };
    const result = await runJob(new JobProviders(attempt(), attempt()), { ...job, graders });
    assert.equal(result.status, "infrastructure_error");
    assert.deepEqual(
      result.tests.map((t) => [t.name, t.status, t.detail]),
      [["t", "error", "The grader host process was lost."]],
    );
  });

  void it("grades the job again when a lease reports its host lost", async () => {
    const jobs = new JobProviders(
      troubled((lease) => (lease === 2 ? "refuse" : undefined)),
      fine(),
    );
    const result = await runJob(jobs, spec("S", ["g"]));
    assert.equal(result.status, "graded");
    assert.equal(result.retried, "the grader host process (no VM in time)");
  });

  void it("treats running out of job time while leasing as a timeout, not a lost host", async () => {
    const jobs = new JobProviders(troubled((lease) => (lease === 3 ? "stall" : undefined)));
    const result = await runJob(jobs, spec("S", ["g"], { jobTimeoutMs: 300 }));
    assert.equal(result.retried, undefined);
    assert.equal(jobs.attempts, 1);
    assert.equal(result.tests[0]?.detail, "Grading timed out.");
  });
});

void describe("verdicts", () => {
  /** A test that begins as planned and ends with `outcome`. */
  function ending(
    name: string,
    maxScore: number,
    outcome: TestOutcome,
    required?: Required,
  ): FakeTest {
    return {
      name,
      maxScore,
      ...(required === undefined ? {} : { required }),
      run: async (host, index) => {
        const reply = await host.beginTest({ type: "beginTest", index });
        assert.ok(reply.ok, "beginTest failed");
        await endWith(host, reply.testId, outcome, `feedback of ${name}`);
      },
    };
  }

  const pass: TestOutcome = { kind: "pass" };
  const fail: TestOutcome = { kind: "fail" };
  const score = (points: number): TestOutcome => ({ kind: "score", score: points });

  void it("takes a test's verdict from the grader, also for a zero-point test", async () => {
    const { provider } = setup({
      g: [
        ending("zero, failed", 0, fail),
        ending("zero, passed", 0, pass),
        ending("zero, scored", 0, score(0)),
        ending("full score", 2, score(2)),
        ending("partial", 2, score(1)),
        ending("failed", 2, fail),
        ending("passed", 2, pass),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    assert.deepEqual(
      result.tests.map((t) => [t.name, t.status, t.score]),
      [
        ["zero, failed", "failed", 0],
        ["zero, passed", "passed", 0],
        ["zero, scored", "passed", 0],
        ["full score", "passed", 2],
        ["partial", "failed", 1],
        ["failed", "failed", 0],
        ["passed", "passed", 2],
      ],
    );
    assert.deepEqual(result.graders, [
      { name: "g", score: 5, maxScore: 8, verdict: { kind: "none" } },
    ]);
    assert.deepEqual(result.verdict, { kind: "none" });
  });

  void it("fails no one on floating-point rounding", async () => {
    const { provider } = setup({
      g: [
        // 1 - 0.9 is 0.09999999999999998.
        ending("tenth", 0.1, score(1 - 0.9)),
        ending("required", 1, score(1 - 0.9), 0.1),
      ],
    });
    const result = await runJob(provider, spec("S", ["g"]));
    // Rounded to a micropoint, and reported so.
    assert.deepEqual(
      result.tests.map((t) => [t.status, t.score]),
      [
        ["passed", 0.1],
        ["failed", 0.1],
      ],
    );
    assert.equal(result.score, 0.2);
    assert.deepEqual(result.verdict, { kind: "passed" });
  });

  void it("sums scores exactly", async () => {
    const { provider } = setup({
      g: Array.from({ length: 3 }, (_, i) => ending(`t${String(i)}`, 0.1, pass)),
    });
    const result = await runJob(provider, spec("S", ["g"]));
    // Not 0.30000000000000004.
    assert.equal(result.score, 0.3);
    assert.equal(result.maxScore, 0.3);
    assert.deepEqual(
      result.graders.map((g) => [g.score, g.maxScore]),
      [[0.3, 0.3]],
    );
  });

  /** A required test whose student VM times out: the submission's doing. */
  const slow: FakeTest = {
    name: "slow",
    maxScore: 1,
    required: true,
    run: async (host, index) => {
      const reply = await host.beginTest({ type: "beginTest", index });
      assert.ok(reply.ok, "beginTest failed");
      assert.equal(await call(host, reply.testId, "hang"), "timeout");
      await endWith(host, reply.testId, fail);
    },
  };

  void it("requires a pass, or a score, of a required test", async () => {
    const { provider } = setup({
      a: [
        ending("gate", 0, pass, true),
        ending("enough", 4, score(2), 2),
        ending("optional", 1, fail),
      ],
      b: [
        ending("gate", 0, fail, true),
        ending("partial", 4, score(3), true),
        ending("short", 4, score(1), 2),
        slow,
      ],
    });
    const result = await runJob(provider, spec("S", ["a", "b"]));
    assert.deepEqual(
      result.tests.map((t) => t.required),
      [true, 2, undefined, true, true, 2, true],
    );
    assert.deepEqual(result.graders, [
      { name: "a", score: 2, maxScore: 5, verdict: { kind: "passed" } },
      {
        name: "b",
        score: 4,
        maxScore: 9,
        verdict: {
          kind: "failed",
          reasons: [
            'required test "gate" failed',
            'required test "partial" failed',
            'required test "short" scored 1 of the 2 required',
            'required test "slow" timed out',
          ],
        },
      },
    ]);
    // a passed, so the job fails on b's reasons alone.
    assert.deepEqual(result.verdict, {
      kind: "failed",
      reasons: [
        'b: required test "gate" failed',
        'b: required test "partial" failed',
        'b: required test "short" scored 1 of the 2 required',
        'b: required test "slow" timed out',
      ],
    });
  });

  void it("knows the plan of a grader compiled in the job, even without tests", async () => {
    const { provider } = setup({ empty: [], fine: [ending("gate", 1, pass, true)] });
    const result = await runJob(provider, spec("S", ["empty", "fine"]));
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.graders.map((g) => [g.name, g.maxScore, g.verdict]),
      [
        ["empty", 0, { kind: "none" }],
        ["fine", 1, { kind: "passed" }],
      ],
    );
    assert.deepEqual(result.verdict, { kind: "passed" });
  });

  void it("gives no verdict after an error, whatever the criteria", async () => {
    const graderError: TestOutcome = { kind: "grader_error", error: "boom" };
    const { provider } = setup({
      // Failed a requirement, but another test's outcome isn't the submission's.
      failed: [ending("gate", 1, fail, true), ending("buggy", 1, graderError)],
      // No criteria at all.
      plain: [ending("buggy", 1, graderError)],
      fine: [ending("gate", 1, pass, true)],
    });
    const result = await runJob(provider, spec("S", ["failed", "plain", "fine"]));
    assert.deepEqual(
      result.graders.map((g) => [g.name, g.verdict]),
      [
        ["failed", { kind: "error", reasons: ['test "buggy" failed in the grader'] }],
        ["plain", { kind: "error", reasons: ['test "buggy" failed in the grader'] }],
        ["fine", { kind: "passed" }],
      ],
    );
    assert.deepEqual(result.verdict, {
      kind: "error",
      reasons: [
        'failed: test "buggy" failed in the grader',
        'plain: test "buggy" failed in the grader',
      ],
    });
  });

  void it("fails every required test of a submission that doesn't compile", async () => {
    const { provider } = setup({
      gated: [ending("gate", 0, pass, true)],
      plain: [ending("t", 1, pass)],
    });
    const job = spec("SYNTAX ERROR", ["gated", "plain"]);
    const graders = await compileGraders(provider, "fake", job.graders, job.limits);
    const result = await runJob(provider, { ...job, graders });
    assert.equal(result.status, "compile_error");
    assert.deepEqual(
      result.graders.map((g) => [g.name, g.verdict]),
      [
        ["gated", { kind: "failed", reasons: ["the submission didn't compile"] }],
        ["plain", { kind: "none" }],
      ],
    );
    assert.deepEqual(result.verdict, {
      kind: "failed",
      reasons: ["gated: the submission didn't compile"],
    });
  });

  void it("passes requirements and verdicts through a remote provider", async () => {
    const { provider: local } = setup({
      g: [ending("gate", 0, pass, true), ending("enough", 2, score(1), 1)],
    });
    const { port1, port2 } = new MessageChannel();
    serveVmProvider(new RpcPeer(messagePortChannel(port1), UNLIMITED), local);
    const remote = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
    try {
      const job = spec("S", ["g"]);
      const graders = await compileGraders(remote, "fake", job.graders, job.limits);
      assert.deepEqual(
        graders[0]?.plan.tests.map((t) => t.required),
        [true, 1],
      );
      const result = await runJob(remote, { ...job, graders });
      assert.deepEqual(
        result.tests.map((t) => [t.status, t.required]),
        [
          ["passed", true],
          ["failed", 1],
        ],
      );
      assert.deepEqual(result.verdict, { kind: "passed" });
    } finally {
      await remote.close();
      port1.close();
    }
  });

  void it("refuses a plan whose required score is above the maximum", async () => {
    const { provider } = setup({ g: [ending("t", 1, pass, 2)] });
    const job = spec("S", ["g"]);
    await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), {
      message: /test "t" is invalid: .*a required score must be at most the maximum score/s,
    });
  });

  /** The job for graders `names`, `g` with a minimum score. */
  function withMinScore(
    source: string,
    names: string[],
    minScore: UncheckedMinScore,
  ): JobSpec<GraderSource> {
    const job = spec(source, names);
    return {
      ...job,
      graders: job.graders.map((g) => (g.name === "g" ? { ...g, minScore } : g)),
    };
  }

  /** Minimum scores as a caller may build them: unchecked, until compiling the grader checks them. */
  type UncheckedMinScore = z.input<typeof MinScore>;
  const points = (n: number): UncheckedMinScore => ({ kind: "points", points: n });
  const percent = (n: number): UncheckedMinScore => ({ kind: "percent", percent: n });

  void it("requires a grader's minimum score, in points or as a percentage", async () => {
    const { provider } = setup({
      g: [ending("a", 4, score(3)), ending("b", 6, score(3))],
    });
    const verdict = async (minScore: MinScore) =>
      (await runJob(provider, withMinScore("S", ["g"], minScore))).verdict;
    assert.deepEqual(await verdict(points(6)), { kind: "passed" });
    assert.deepEqual(await verdict(points(7)), {
      kind: "failed",
      reasons: ["g: scored 6, below the minimum of 7"],
    });
    assert.deepEqual(await verdict(percent(60)), { kind: "passed" });
    assert.deepEqual(await verdict(percent(60.5)), {
      kind: "failed",
      reasons: ["g: scored 60% (6 of 10), below the minimum of 60.5%"],
    });
  });

  void it("fails no one on rounding in a minimum score either", async () => {
    // 1 - 0.9 is 0.09999999999999998: below 0.1, and below 10% of 1.
    const { provider } = setup({ g: [ending("a", 1, score(1 - 0.9))] });
    for (const minScore of [points(0.1), percent(10)]) {
      const result = await runJob(provider, withMinScore("S", ["g"], minScore));
      assert.deepEqual(result.verdict, { kind: "passed" }, JSON.stringify(minScore));
    }
    // Shown without the rounding error.
    const short = await runJob(provider, withMinScore("S", ["g"], points(0.11)));
    assert.deepEqual(short.verdict, {
      kind: "failed",
      reasons: ["g: scored 0.1, below the minimum of 0.11"],
    });
  });

  void it("never meets a positive minimum with no points", async () => {
    const { provider } = setup({ g: [ending("a", 1, fail), ending("b", 1, score(1e-7))] });
    const result = await runJob(provider, withMinScore("S", ["g"], points(0.000001)));
    assert.deepEqual(result.verdict, {
      kind: "failed",
      reasons: ["g: scored 0, below the minimum of 0.000001"],
    });
  });

  void it("never shows a percentage as reaching the minimum it is below", async () => {
    const { provider } = setup({ g: [ending("a", 1e6, score(999999.999999))] });
    const result = await runJob(provider, withMinScore("S", ["g"], percent(100)));
    assert.deepEqual(result.verdict, {
      kind: "failed",
      reasons: ["g: scored 99.999999% (999999.999999 of 1000000), below the minimum of 100%"],
    });
  });

  void it("compares a percentage exactly", async () => {
    // 1 of 3 is 33.333...%.
    const { provider } = setup({ g: [ending("a", 1, pass), ending("b", 2, fail)] });
    const verdict = async (minScore: MinScore) =>
      (await runJob(provider, withMinScore("S", ["g"], minScore))).verdict;
    assert.deepEqual(await verdict(percent(33.333333)), { kind: "passed" });
    assert.deepEqual(await verdict(percent(33.333334)), {
      kind: "failed",
      reasons: ["g: scored 33.333333% (1 of 3), below the minimum of 33.333334%"],
    });
  });

  void it("gives every reason a grader failed, and fails a submission that doesn't compile", async () => {
    const { provider } = setup({
      g: [ending("gate", 1, fail, true), ending("rest", 4, score(1))],
      other: [ending("t", 1, pass)],
    });
    const result = await runJob(provider, withMinScore("S", ["g", "other"], points(3)));
    assert.deepEqual(
      result.graders.map((g) => [g.name, g.verdict]),
      [
        [
          "g",
          {
            kind: "failed",
            reasons: ['required test "gate" failed', "scored 1, below the minimum of 3"],
          },
        ],
        ["other", { kind: "none" }],
      ],
    );
    const job = withMinScore("SYNTAX ERROR", ["g"], percent(10));
    const graders = await compileGraders(provider, "fake", job.graders, job.limits);
    const broken = await runJob(provider, { ...job, graders });
    assert.deepEqual(broken.verdict, {
      kind: "failed",
      reasons: ["g: the submission didn't compile"],
    });
  });

  void it("refuses a minimum score finer than a micropoint, or out of range", async () => {
    const { provider } = setup({ g: [ending("a", 1, fail)] });
    for (const [minScore, message] of [
      [points(1e-10), "1e-10 (above 0 and at most 1000000, with at most 6 decimal places)"],
      [points(0), "0 (above 0 and at most 1000000, with at most 6 decimal places)"],
      [points(NaN), "NaN (above 0 and at most 1000000, with at most 6 decimal places)"],
      [percent(1e-7), "1e-7% (above 0% and at most 100%, with at most 6 decimal places)"],
      [percent(101), "101% (above 0% and at most 100%, with at most 6 decimal places)"],
    ] as const) {
      const job = withMinScore("S", ["g"], minScore);
      await assert.rejects(compileGraders(provider, "fake", job.graders, job.limits), {
        message: `grader g does not compile: invalid minimum score: ${message}`,
      });
      // Compiled in the job, it is the job's grader error, with no verdict.
      const result = await runJob(provider, job);
      assert.equal(result.status, "grader_error");
      assert.equal(result.verdict.kind, "error");
    }
  });

  void it("keeps a compiled grader's minimum score in the plan it was checked with", async () => {
    const { provider } = setup({ g: [ending("a", 1, pass), ending("b", 1, fail)] });
    const minimum = { kind: "points" as const, points: 2 };
    const job = withMinScore("S", ["g"], minimum);
    const [compiled] = await compileGraders(provider, "fake", job.graders, job.limits);
    assert.ok(compiled);
    assert.deepEqual(compiled.plan.minScore, points(2));
    // Changing what it was checked from, e.g. a setting edited while a
    // batch runs, changes nothing: every job uses the criteria checked.
    minimum.points = 1;
    const result = await runJob(provider, { ...job, graders: [compiled] });
    assert.deepEqual(result.verdict, {
      kind: "failed",
      reasons: ["g: scored 1, below the minimum of 2"],
    });
    assert.ok(Object.isFrozen(compiled.plan.tests) && Object.isFrozen(compiled.plan.minScore));
    // Nor can a compiled grader's plan be replaced with one checked for other tests.
    assert.ok(Object.isFrozen(compiled));
    const other = checkPlan([], undefined);
    assert.ok(other.ok);
    assert.throws(() => {
      // @ts-expect-error Its plan is read-only.
      compiled.plan = other.plan;
    }, TypeError);
    // Nor can one be made unchecked: only checkPlan makes a plan, and a
    // compiled grader has no minimum score of its own to replace.
    /* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- checks that it doesn't type-check */
    // @ts-expect-error A plan must be checked.
    const forged: Plan = { tests: [], minScore: points(1e-10) };
    /* eslint-enable @typescript-eslint/no-unsafe-class-instance-assignment */
    // @ts-expect-error The minimum score is the plan's.
    const repaired: CompiledGrader = { ...compiled, minScore: points(1e-10) };
    assert.ok(forged);
    assert.ok(repaired);
  });

  void it("refuses a minimum score the grader's tests can't reach, or that means nothing", async () => {
    const { provider } = setup({ g: [ending("a", 2, pass), ending("zero", 0, pass)] });
    const above = withMinScore("S", ["g"], points(3));
    await assert.rejects(compileGraders(provider, "fake", above.graders, above.limits), {
      message: "grader g does not compile: the minimum score, 3, is above the grader's maximum, 2",
    });
    // Compiled in the job, it is the job's grader error.
    const result = await runJob(provider, above);
    assert.equal(result.status, "grader_error");
    assert.match(result.error ?? "", /the minimum score, 3, is above the grader's maximum, 2/);
    assert.equal(result.verdict.kind, "error");

    const { provider: zero } = setup({ g: [ending("zero", 0, pass)] });
    const meaningless = withMinScore("S", ["g"], percent(50));
    await assert.rejects(compileGraders(zero, "fake", meaningless.graders, meaningless.limits), {
      message:
        "grader g does not compile: a minimum score of 50% means nothing: " +
        "the grader's tests score no points",
    });
  });
});
