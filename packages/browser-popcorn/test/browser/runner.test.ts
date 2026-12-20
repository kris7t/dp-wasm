/**
 * The in-browser runner with Popcorn: the page client, the coordinator's and
 * the host frames, each a sandbox with an opaque origin that makes no
 * requests, and Popcorn's workers under the sandbox's runtime. The test is
 * the page.
 */
import { BrowserGrader, loadSandboxFiles } from "@dp-wasm/browser";
import type { GraderSource, JobSpec } from "@dp-wasm/core";
import type { Isolation, JobResult } from "@dp-wasm/model";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commands } from "vitest/browser";

import type { HostWatch, WatchedHostFrames } from "./commands.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    popcornBundleCooked(): Promise<boolean>;
    fibJob(submission: string, isolation?: Isolation): Promise<JobSpec<GraderSource>>;
    outOfProcessFrames(): Promise<string[]>;
    watchHostFrames(watch: HostWatch): Promise<void>;
    hostFrames(): Promise<WatchedHostFrames>;
  }
}

const cooked = await commands.popcornBundleCooked();

describe.skipIf(!cooked)("in-browser runner", () => {
  let grader: BrowserGrader;

  beforeAll(async () => {
    const files = await loadSandboxFiles(new URL("/dp-wasm/manifest.json", location.href));
    grader = await BrowserGrader.open({ files });
  });

  afterAll(() => {
    grader.close();
  });

  async function grade(...submissions: string[]): Promise<JobResult[]> {
    const jobs = await Promise.all(submissions.map((submission) => commands.fibJob(submission)));
    return Promise.all(jobs.map((job) => grader.grade(job)));
  }

  /** Grades `job`, doing `watch` with its host frames. */
  async function watched(
    watch: HostWatch,
    job: JobSpec<GraderSource>,
  ): Promise<{ result: JobResult; hosts: WatchedHostFrames }> {
    await commands.watchHostFrames(watch);
    const [graded] = await Promise.allSettled([grader.grade(job)]);
    // Ends watching whatever happened.
    const hosts = await commands.hostFrames();
    if (graded.status === "rejected") throw graded.reason;
    return { result: graded.value, hosts };
  }

  it("runs in a cross-origin isolated page", () => {
    expect(crossOriginIsolated).toBe(true);
  });

  it("runs the coordinator's frame out of the page's process", async () => {
    // Chromium isolates sandboxed frames by default, grouped by site: the
    // host frames share the coordinator's process (see Browser mode).
    expect(await commands.outOfProcessFrames()).toEqual(["about:srcdoc"]);
  });

  it("runs VMs in host frames with opaque origins of their own, without network", async () => {
    const { result, hosts } = await watched("probe", await commands.fibJob("good.exs"));
    expect(result.status).toBe("graded");
    expect(hosts.probe).toMatchObject({
      origin: "null",
      isolated: true,
      nested: true,
      parentDocument: "SecurityError",
      importBlocked: true,
      xhrBlocked: true,
    });
    expect(hosts.probe?.csp).toMatch(/^default-src 'none'; script-src 'sha256-[^']+' blob: /);
    // Nothing reached the network while grading.
    expect(hosts.requests).toEqual([]);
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

  it("runs each VM in a host frame of its own with process isolation", async () => {
    const isolation = { student: "process", grader: "process" } as const;
    const own = await watched("count", await commands.fibJob("good.exs", isolation));
    const shared = await watched("count", await commands.fibJob("good.exs"));
    for (const { result } of [own, shared]) {
      expect(result.status).toBe("graded");
      expect(result.score).toBe(2);
    }
    // One per role; or one per VM: the grader's compile and two tests, the
    // submission's compile and two tests.
    expect(shared.hosts.count).toBe(2);
    expect(own.hosts.count).toBe(6);
  });

  for (const [how, watch] of [
    ["reports that its worker failed", "report-failure"],
    ["navigates away", "navigate"],
  ] as const) {
    it(`grades a job again when a host frame ${how}`, async () => {
      const { result } = await watched(watch, await commands.fibJob("good.exs"));
      expect(result.status).toBe("graded");
      expect(result.score).toBe(2);
      expect(result.retried).toBeDefined();
    });
  }

  it("grades jobs sent at once one after another", async () => {
    const results = await grade("good.exs", "broken.exs", "good.exs");
    expect(results.map((result) => [result.submission, result.status, result.score])).toEqual([
      ["good.exs", "graded", 2],
      ["broken.exs", "compile_error", 0],
      ["good.exs", "graded", 2],
    ]);
  });
});
