/**
 * The in-browser runner with SWI-Prolog: its VMs' workers start under the
 * host frames' sandbox, from the files the page gives, and grade with the
 * example's public grader as `dp-grade --bundle` bundles it. The runner's
 * own behaviour is tested with Popcorn. The test is the page.
 */
import {
  BrowserGrader,
  type GradingPackage,
  loadGradingPackage,
  loadSandboxAssets,
} from "@dp-wasm/browser";
import type { Isolation, JobResult } from "@dp-wasm/model";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commands } from "vitest/browser";

import type { HostWatch, WatchedHostFrames } from "../../../browser/test/browser/commands.ts";

const EXAMPLE = "prolog/fib";

describe("in-browser runner with SWI-Prolog", () => {
  let grader: BrowserGrader;
  let fib: GradingPackage;

  beforeAll(async () => {
    const [sandbox, assignment] = await Promise.all([
      loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href)),
      commands
        .bundleExample(EXAMPLE)
        .then((path) => loadGradingPackage(new URL(path, location.href))),
    ]);
    fib = assignment;
    grader = await BrowserGrader.open({ sandbox });
  });

  afterAll(() => {
    grader.close();
  });

  /** Grades `source` as `name`, doing `watch` with its host frames. */
  async function watched(
    watch: HostWatch,
    name: string,
    source: string,
    isolation?: Isolation,
  ): Promise<{ result: JobResult; hosts: WatchedHostFrames }> {
    await commands.watchHostFrames(watch);
    const [graded] = await Promise.allSettled([
      grader.grade(fib, name, source, isolation && { isolation }),
    ]);
    // Ends watching whatever happened.
    const hosts = await commands.hostFrames();
    if (graded.status === "rejected") throw graded.reason;
    return { result: graded.value, hosts };
  }

  const tests = ["fib(0)", "fib(1)", "fib(7)", "fib(12)", "negative"];

  it("grades a submission that passes, without network", async () => {
    const source = await commands.exampleSubmission(EXAMPLE, "good.pl");
    const { result, hosts } = await watched("count", "good.pl", source);
    expect(result.status).toBe("graded");
    expect(result.tests.map((test) => [test.name, test.status])).toEqual(
      tests.map((name) => [name, "passed"]),
    );
    expect(result.score).toBe(5);
    expect(hosts.requests).toEqual([]);
  });

  it("grades a submission that leaves extra answers", async () => {
    const source = await commands.exampleSubmission(EXAMPLE, "extra_answer.pl");
    const result = await grader.grade(fib, "extra_answer.pl", source);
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
    const result = await grader.grade(fib, "broken.pl", "fib(N, F) :- \n");
    expect(result.status).toBe("compile_error");
  });

  it("stops a submission that doesn't terminate", async () => {
    const result = await grader.grade(fib, "loop.pl", "fib(_, _) :- repeat, fail.\n");
    expect(result.status).toBe("graded");
    expect(result.tests.map((test) => test.status)).toEqual(tests.map(() => "timeout"));
    expect(result.score).toBe(0);
  });

  it("runs each VM in a host frame of its own with process isolation", async () => {
    const source = await commands.exampleSubmission(EXAMPLE, "good.pl");
    const isolation = { student: "process", grader: "process" } as const;
    const own = await watched("count", "good.pl", source, isolation);
    expect(own.result.score).toBe(5);
    expect(own.hosts.count).toBeGreaterThan(2);
  });

  it("refuses a grading package compiled by another version of the runtime", async () => {
    const other = { ...fib, runtime: { ...fib.runtime, fingerprint: `sha256-${"A".repeat(43)}=` } };
    await expect(grader.grade(other, "good.pl", "")).rejects.toThrow(
      /compiled by another version of swipl/,
    );
  });
});
