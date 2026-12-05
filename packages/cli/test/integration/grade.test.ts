/**
 * End-to-end: grades the example assignment's submissions with real Popcorn
 * VMs in sandboxed host processes. Needs the cooked bundle
 * (`npm run build:bundle`).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { runJob } from "@dp-wasm/core";
import { type Assignment, jobSpec, loadAssignment, ProcessPool } from "@dp-wasm/node";
import type { JobResult, TestResult } from "@dp-wasm/protocol";

const root = join(import.meta.dirname, "../../../..");
const example = join(root, "examples/fib");
const bundle = join(root, "packages/runtime-popcorn/bundle/index.mjs");

void describe(
  "grading examples/fib",
  { skip: !existsSync(bundle) && "run npm run build:bundle first" },
  () => {
    let pool: ProcessPool;
    let assignment: Assignment;
    const results = new Map<string, JobResult>();

    before(async () => {
      pool = new ProcessPool({ studentProcesses: 2, graderProcesses: 2, slotsPerProcess: 2 });
      assignment = await loadAssignment(example);
      const names = ["good", "slow", "broken", "evil", "forge"];
      await Promise.all(
        names.map(async (name) => {
          const source = await readFile(join(example, "submissions", `${name}.exs`), "utf8");
          const spec = jobSpec(assignment, name, source);
          if (name === "evil") {
            // Give the VM's memory and output limits time to trigger on busy runners.
            spec.limits = { ...spec.limits, testTimeoutMs: 5_000 };
          }
          results.set(name, await runJob(pool, spec));
        }),
      );
    });

    after(() => pool.close());

    const test = (submission: string, name: string): TestResult => {
      const found = results.get(submission)?.tests.find((t) => t.name === name);
      assert.ok(found, `${submission}: no test "${name}"`);
      return found;
    };

    void it("gives a correct submission full marks", () => {
      const result = results.get("good");
      assert.equal(result?.status, "graded");
      assert.equal(result.score, result.maxScore);
      assert.equal(result.maxScore, 15);
      assert.equal(test("good", "greet returns :ok").stdout, "Hello, Ada!\n");
    });

    void it("reports compile errors without running graders", () => {
      const result = results.get("broken");
      assert.equal(result?.status, "compile_error");
      assert.match(result.compile.diagnostics.join("\n"), /solution\.exs:3/);
      assert.deepEqual(result.tests, []);
    });

    void it("times out slow code per test", () => {
      assert.equal(test("slow", "fib(10)").status, "passed");
      assert.equal(test("slow", "fib(90)").status, "timeout");
    });

    void it("contains malicious submissions", () => {
      // A pid stays in the student VM as a handle; an unknown atom arrives as UnknownAtom.
      assert.equal(test("evil", "fib(10)").status, "failed");
      assert.match(
        test("evil", "fib(1)").feedback ?? "",
        /UnknownAtom<:an_atom_the_grader_has_never_seen>/,
      );
      // System.halt and memory exhaustion end the VM, not the host process.
      assert.equal(test("evil", "fib(-1) raises ArgumentError").status, "crashed");
      assert.match(test("evil", "fib(20)").detail ?? "", /eheap_alloc/);
      // Asking the host to run JavaScript is refused.
      assert.match(test("evil", "apply_twice").feedback ?? "", /JavaScript interop is disabled/);
      const flood = test("evil", "greet returns :ok");
      assert.equal(flood.status, "crashed");
      assert.equal(flood.detail, "Output limit exceeded.");
      assert.equal(Buffer.byteLength(flood.stdout ?? ""), assignment.manifest.limits.outputBytes);
    });

    void it("enforces deadlines even when the student-side stub is replaced", () => {
      const result = results.get("forge");
      assert.equal(result?.score, 0);
      assert.equal(test("forge", "fib(10)").status, "timeout");
    });

    void it("records separate streams for compilation and for each test", async () => {
      const spec = jobSpec(
        assignment,
        "streams",
        `
        IO.write("compile out")
        IO.write(:stderr, "compile err")

        defmodule Solution do
          def print do
            IO.write("test out")
            Task.await(Task.async(fn -> IO.write(:stderr, "test err") end))
          end

          def overflow do
            IO.write(String.duplicate("x", 30))
            IO.write(:stderr, "éé")
          end
        end
        `,
      );
      const result = await runJob(pool, {
        ...spec,
        limits: { ...spec.limits, outputBytes: 32 },
        graders: [
          {
            name: "streams",
            fileName: "streams.exs",
            include: [],
            source: `
            Sandbox.test("printing", fn t ->
              {:ok, :ok} = Sandbox.call(t, Solution, :print, [])
              {:ok, :ok} = Sandbox.call(t, Solution, :print, [])
            end)

            Sandbox.test("overflow", fn t ->
              {:error, :output_limit} = Sandbox.call(t, Solution, :overflow, [])
            end)

            Sandbox.test("quiet", fn _ -> :pass end)
            `,
          },
        ],
      });
      assert.equal(result.status, "graded");
      assert.equal(result.compile.stdout, "compile out");
      assert.equal(result.compile.stderr, "compile err");
      const [printing, overflow, quiet] = result.tests;
      assert.equal(printing?.status, "passed");
      assert.equal(printing.stdout, "test outtest out");
      assert.equal(printing.stderr, "test errtest err");
      assert.equal(overflow?.status, "crashed");
      assert.equal(overflow.detail, "Output limit exceeded.");
      assert.equal(overflow.stdout, "x".repeat(30));
      assert.equal(overflow.stderr, "é");
      assert.equal(quiet?.stdout, undefined);
      assert.equal(quiet?.stderr, undefined);
    });
  },
);
