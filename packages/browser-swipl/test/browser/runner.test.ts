/**
 * The in-browser runner with SWI-Prolog: its VMs' workers start under the
 * sandbox, from the files the page gives, and grade with the
 * example's public grader as `dp-grade --bundle` bundles it. The runner's
 * own behaviour is tested with Popcorn. The test is the page.
 */
import {
  BrowserRunner,
  type GradingPackage,
  loadGradingPackage,
  loadSandboxAssets,
} from "@dp-wasm/browser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commands } from "vitest/browser";

import type {} from "../../../browser/test/browser/commands.ts";

const EXAMPLE = "prolog/fib";

describe("in-browser runner with SWI-Prolog", () => {
  let runner: BrowserRunner;
  let fib: GradingPackage;

  beforeAll(async () => {
    const [sandbox, assignment] = await Promise.all([
      loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href)),
      commands
        .bundleExample(EXAMPLE)
        .then((path) => loadGradingPackage(new URL(path, location.href))),
    ]);
    fib = assignment;
    runner = new BrowserRunner({ sandbox });
  });

  afterAll(() => {
    runner.close();
  });

  const tests = ["fib(0)", "fib(1)", "fib(7)", "fib(12)", "negative"];

  it("grades a submission that passes, without network", async () => {
    const source = await commands.exampleSubmission(EXAMPLE, "good.pl");
    await commands.watchRequests();
    const result = await runner.grade(fib, "good.pl", source);
    expect(await commands.requests()).toEqual([]);
    expect(result.status).toBe("graded");
    expect(result.tests.map((test) => [test.name, test.status])).toEqual(
      tests.map((name) => [name, "passed"]),
    );
    expect(result.score).toBe(5);
  });

  it("grades a submission that leaves extra answers", async () => {
    const source = await commands.exampleSubmission(EXAMPLE, "extra_answer.pl");
    const result = await runner.grade(fib, "extra_answer.pl", source);
    expect(result.status).toBe("graded");
    expect(result.tests.map((test) => test.status)).toEqual([
      "failed",
      "failed",
      "failed",
      "failed",
      "passed",
    ]);
  });

  it("reports a syntax error", async () => {
    const result = await runner.grade(fib, "broken.pl", "fib(N, F) :- \n");
    expect(result.status).toBe("compile_error");
  });

  it("stops a submission that doesn't terminate", async () => {
    const result = await runner.grade(fib, "loop.pl", "fib(_, _) :- repeat, fail.\n");
    expect(result.status).toBe("graded");
    expect(result.tests.map((test) => test.status)).toEqual(tests.map(() => "timeout"));
    expect(result.score).toBe(0);
  });

  it("refuses a grading package compiled by another version of the runtime", async () => {
    const other = { ...fib, runtime: { ...fib.runtime, fingerprint: `sha256-${"A".repeat(43)}=` } };
    await expect(runner.grade(other, "good.pl", "")).rejects.toThrow(
      /compiled by another version of swipl/,
    );
  });
});
