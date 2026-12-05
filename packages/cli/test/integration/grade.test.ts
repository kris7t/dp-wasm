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
          results.set(name, await runJob(pool, jobSpec(assignment, name, source)));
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
    });

    void it("reports compile errors without running graders", () => {
      const result = results.get("broken");
      assert.equal(result?.status, "compile_error");
      assert.match(result.compile.diagnostics.join("\n"), /solution\.exs:3/);
      assert.deepEqual(result.tests, []);
    });

    void it("times out slow code per test", () => {
      assert.equal(test("slow", "fib(10) == 55").status, "passed");
      assert.equal(test("slow", "fib(90) is fast").status, "timeout");
    });

    void it("contains malicious submissions", () => {
      // A pid stays in the student VM as a handle; an unknown atom arrives as UnknownAtom.
      assert.equal(test("evil", "fib(10) == 55").status, "failed");
      assert.match(
        test("evil", "fib(1)").feedback ?? "",
        /UnknownAtom<:an_atom_the_grader_has_never_seen>/,
      );
      // System.halt and memory exhaustion end the VM, not the host process.
      assert.equal(test("evil", "fib(-1) raises ArgumentError").status, "crashed");
      assert.match(test("evil", "fib(20)").detail ?? "", /eheap_alloc/);
      // Asking the host to run JavaScript is refused.
      assert.match(test("evil", "apply_twice").feedback ?? "", /JavaScript interop is disabled/);
      assert.equal(test("evil", "greet prints a greeting").status, "timeout");
    });

    void it("enforces deadlines even when the student-side stub is replaced", () => {
      const result = results.get("forge");
      assert.equal(result?.score, 0);
      assert.equal(test("forge", "fib(10) == 55").status, "timeout");
    });
  },
);
