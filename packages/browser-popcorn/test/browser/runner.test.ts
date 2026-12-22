/**
 * The in-browser runner with Popcorn: a sandbox frame with an opaque origin
 * that makes no requests, with the coordinator, the host workers and
 * Popcorn's workers in it, grading with the example's public grader as
 * `dp-grade --bundle` bundles it. The test is the page.
 */
import {
  BrowserRunner,
  type GradingPackage,
  loadGradingPackage,
  loadSandboxAssets,
} from "@dp-wasm/browser";
import type { JobResult } from "@dp-wasm/model";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commands, server } from "vitest/browser";

import type {} from "../../../browser/test/browser/commands.ts";
import type {} from "./commands.ts";

const EXAMPLE = "elixir/fib";

const cooked = await commands.popcornBundleCooked();

describe.skipIf(!cooked)("in-browser runner", () => {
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

  async function grade(...submissions: string[]): Promise<JobResult[]> {
    const sources = await Promise.all(
      submissions.map((name) => commands.exampleSubmission(EXAMPLE, name)),
    );
    return Promise.all(submissions.map((name, i) => runner.grade(fib, name, sources[i] ?? "")));
  }

  it("runs in a cross-origin isolated page", () => {
    expect(crossOriginIsolated).toBe(true);
  });

  it("runs the sandbox out of the page's process, with an opaque origin and no network", async () => {
    await commands.watchRequests();
    const [result] = await grade("good.exs");
    // Nothing reached the network while grading.
    expect(await commands.requests()).toEqual([]);
    expect(result?.score).toBe(2);
    // Only Chromium isolates sandboxed frames (see Browser mode).
    if (server.browser === "chromium")
      expect(await commands.outOfProcessFrames()).toEqual(["about:srcdoc"]);
    const { csp, ...probe } = await commands.probeSandbox();
    expect(probe).toEqual({
      origin: "null",
      isolated: true,
      parentDocument: "SecurityError",
      importBlocked: true,
      xhrBlocked: true,
    });
    expect(csp).toMatch(/^default-src 'none'; script-src 'sha256-[^']+' blob: /);
  });

  it("grades a submission that passes", async () => {
    const [result] = await grade("good.exs");
    expect(result?.status).toBe("graded");
    expect(result?.tests.map((test) => [test.name, test.status])).toEqual([
      ["fib(10)", "passed"],
      ["greet returns :ok", "passed"],
    ]);
    expect(result?.tests[1]?.stdout).toBe("Hello, Ada!\n");
    expect(result?.score).toBe(2);
  });

  it("reports a compile error", async () => {
    const [result] = await grade("broken.exs");
    expect(result?.status).toBe("compile_error");
  });

  it("contains a hostile submission", async () => {
    const [result] = await grade("evil.exs");
    expect(result?.status).toBe("graded");
    // `fib(10)` returns a pid, `greet` floods its output.
    expect(result?.tests.map((test) => [test.name, test.status, test.detail])).toEqual([
      ["fib(10)", "failed", undefined],
      ["greet returns :ok", "crashed", "Output limit exceeded."],
    ]);
    expect(result?.score).toBe(0);
  });

  it("runs process isolation as vm, and says so", async () => {
    const source = await commands.exampleSubmission(EXAMPLE, "good.exs");
    const isolation = { student: "process", grader: "process" } as const;
    const result = await runner.grade(fib, "good.exs", source, { isolation });
    expect(result.score).toBe(2);
    expect(result.isolation).toEqual({ student: "vm", grader: "vm" });
  });

  it("stops a submission that loops, and grades the next", async () => {
    const looping =
      "defmodule Solution do\n  def fib(n), do: fib(n)\n  def greet(n), do: greet(n)\nend\n";
    const result = await runner.grade(fib, "loop.exs", looping);
    expect(result.tests.map((test) => test.status)).toEqual(["timeout", "timeout"]);
    expect(result.retried).toBeUndefined();
    const [next] = await grade("good.exs");
    expect(next?.score).toBe(2);
  });

  for (const [how, loss] of [
    ["reports that its worker failed", "report-failure"],
    ["goes away without a word", "navigate"],
  ] as const) {
    it(`grades a job again in another sandbox when the first ${how}`, async () => {
      const [before] = await grade("good.exs");
      expect(before?.retried).toBeUndefined();
      const graded = grade("good.exs");
      await new Promise((resolve) => setTimeout(resolve, 200));
      await commands.loseSandbox(loss);
      const [result] = await graded;
      expect(result?.score).toBe(2);
      expect(result?.retried).toMatch(/^the sandbox \((it failed: test|it stopped answering)\)$/);
      expect(document.querySelectorAll("iframe")).toHaveLength(1);
    });
  }

  it("refuses a grading package compiled by another version of the runtime", async () => {
    const other = { ...fib, runtime: { ...fib.runtime, fingerprint: `sha256-${"A".repeat(43)}=` } };
    await expect(runner.grade(other, "good.exs", "")).rejects.toThrow(
      /compiled by another version of popcorn/,
    );
  });

  it("grades jobs sent at once one after another", async () => {
    const results = await grade("good.exs", "broken.exs", "good.exs");
    expect(results.map((result) => [result.submission, result.status, result.score])).toEqual([
      ["good.exs", "graded", 2],
      ["broken.exs", "compile_error", 0],
      ["good.exs", "graded", 2],
    ]);
  });

  it("removes the sandbox when closed, and rejects the jobs left", async () => {
    const frames = () => document.querySelectorAll("iframe").length;
    const others = frames();
    const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
    const closing = new BrowserRunner({ sandbox });
    const source = await commands.exampleSubmission(EXAMPLE, "good.exs");
    const jobs = ["first", "second"].map((name) => closing.grade(fib, name, source));
    const settled = Promise.allSettled(jobs);
    await expect.poll(frames).toBe(others + 1);
    closing.close();
    for (const job of await settled) {
      expect(job).toMatchObject({
        status: "rejected",
        reason: { message: "the runner is closed" },
      });
    }
    // Neither job starts another.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(frames()).toBe(others);
    await expect(closing.grade(fib, "third", source)).rejects.toThrow("the runner is closed");
  });
});
