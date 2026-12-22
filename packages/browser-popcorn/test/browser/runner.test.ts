/**
 * The in-browser runner with Popcorn: the coordinator in the page, the host
 * frames, each a sandbox with an opaque origin that makes no requests, and Popcorn's workers under the sandbox's runtime, grading with
 * the example's public grader as `dp-grade --bundle` bundles it. The test is
 * the page.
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
import type {} from "./commands.ts";

const EXAMPLE = "elixir/fib";

const cooked = await commands.popcornBundleCooked();

describe.skipIf(!cooked)("in-browser runner", () => {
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
    grader = new BrowserGrader({ sandbox });
  });

  afterAll(() => {
    grader.close();
  });

  async function grade(...submissions: string[]): Promise<JobResult[]> {
    const sources = await Promise.all(
      submissions.map((name) => commands.exampleSubmission(EXAMPLE, name)),
    );
    return Promise.all(submissions.map((name, i) => grader.grade(fib, name, sources[i] ?? "")));
  }

  /** Grades `submission`, doing `watch` with its host frames. */
  async function watched(
    watch: HostWatch,
    submission: string,
    isolation?: Isolation,
    using = grader,
  ): Promise<{ result: JobResult; hosts: WatchedHostFrames }> {
    const source = await commands.exampleSubmission(EXAMPLE, submission);
    await commands.watchHostFrames(watch);
    const [graded] = await Promise.allSettled([
      using.grade(fib, submission, source, isolation && { isolation }),
    ]);
    // Ends watching whatever happened.
    const hosts = await commands.hostFrames();
    if (graded.status === "rejected") throw graded.reason;
    return { result: graded.value, hosts };
  }

  it("runs in a cross-origin isolated page", () => {
    expect(crossOriginIsolated).toBe(true);
  });

  /** The frames in processes of their own, as Chromium lists them, while grading. */
  async function processesWhile(using: BrowserGrader, isolation?: Isolation): Promise<Set<string>> {
    const source = await commands.exampleSubmission(EXAMPLE, "good.exs");
    const grading = { done: false };
    const graded = using
      .grade(fib, "good.exs", source, isolation && { isolation })
      .finally(() => (grading.done = true));
    const seen = new Set<string>();
    while (!grading.done) for (const url of await commands.outOfProcessFrames()) seen.add(url);
    expect((await graded).score).toBe(2);
    return seen;
  }

  it("runs the host frames out of the page's process", async () => {
    // Chromium isolates sandboxed frames by default, grouped by site: the
    // host frames share a process (see Browser mode).
    expect([...(await processesWhile(grader))]).toEqual(["about:srcdoc"]);
  });

  it("runs VMs in host frames with opaque origins of their own, without network", async () => {
    const { result, hosts } = await watched("probe", "good.exs");
    expect(result.status).toBe("graded");
    expect(hosts.probe).toMatchObject({
      origin: "null",
      isolated: true,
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
    const own = await watched("count", "good.exs", isolation);
    const shared = await watched("count", "good.exs");
    for (const { result } of [own, shared]) {
      expect(result.status).toBe("graded");
      expect(result.score).toBe(2);
    }
    // One per role; or one per VM: the grader's two tests (it was compiled
    // ahead), the submission's compile and two tests.
    expect(shared.hosts.count).toBe(2);
    expect(own.hosts.count).toBe(5);
  });

  for (const [how, watch] of [
    ["reports that its worker failed", "report-failure"],
    ["navigates away", "navigate"],
  ] as const) {
    it(`grades a job again when a host frame ${how}`, async () => {
      const { result } = await watched(watch, "good.exs");
      expect(result.status).toBe("graded");
      expect(result.score).toBe(2);
      expect(result.retried).toBeDefined();
    });
  }

  it("refuses a grading package compiled by another version of the runtime", async () => {
    const other = { ...fib, runtime: { ...fib.runtime, fingerprint: `sha256-${"A".repeat(43)}=` } };
    await expect(grader.grade(other, "good.exs", "")).rejects.toThrow(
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

  it("removes the host frames when closed, and rejects the jobs left", async () => {
    const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
    const closing = new BrowserGrader({ sandbox });
    const source = await commands.exampleSubmission(EXAMPLE, "good.exs");
    const jobs = ["first", "second"].map((name) => closing.grade(fib, name, source));
    const settled = Promise.allSettled(jobs);
    await expect.poll(() => document.querySelectorAll("iframe").length).toBeGreaterThan(0);
    closing.close();
    for (const job of await settled) {
      expect(job).toMatchObject({
        status: "rejected",
        reason: { message: "the grader is closed" },
      });
    }
    // Neither job starts frames again.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    await expect(closing.grade(fib, "third", source)).rejects.toThrow("the grader is closed");
  });

  describe("with bootstrap URLs", () => {
    // Each frame gets an origin of its own, under *.localhost.
    const pattern = (name: string) =>
      `${location.protocol}//{id}.${name}.localhost:${location.port}/dp-wasm/bootstrap.html`;
    const BOOTSTRAP =
      /^http:\/\/[0-9a-f]{20}\.(student|grader)\.localhost:\d+\/dp-wasm\/bootstrap\.html$/;
    let isolated: BrowserGrader;

    beforeAll(async () => {
      const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
      isolated = new BrowserGrader({
        sandbox,
        bootstrap: { student: pattern("student"), grader: pattern("grader") },
      });
    });

    afterAll(() => {
      isolated.close();
    });

    it("loads host frames from them, which install the policy and make no other request", async () => {
      const { result, hosts } = await watched("probe", "good.exs", undefined, isolated);
      expect(result.status).toBe("graded");
      expect(result.score).toBe(2);
      expect(hosts.probe).toMatchObject({
        origin: "null",
        isolated: true,
        parentDocument: "SecurityError",
        importBlocked: true,
        xhrBlocked: true,
        csp: "default-src 'none'; script-src blob: 'wasm-unsafe-eval'; worker-src blob:; base-uri 'none'; form-action 'none'",
      });
      // The host frames' bootstrap documents, one per role.
      expect(hosts.requests).toHaveLength(2);
      for (const url of hosts.requests) expect(url).toMatch(BOOTSTRAP);
    });

    it("loads them without cookies or a referrer", async () => {
      await commands.setCookies(
        ["student", "grader"].map((role) => pattern(role).replace("{id}.", "")),
      );
      const { result, hosts } = await watched("count", "good.exs", undefined, isolated);
      expect(result.score).toBe(2);
      expect(hosts.requests).toHaveLength(2);
      expect(hosts.credentials).toEqual([]);
    });

    it("gives each host frame an origin, and so a process, of its own", async () => {
      const isolation = { student: "process", grader: "process" } as const;
      const seen = [...(await processesWhile(isolated, isolation))];
      for (const url of seen) expect(url).toMatch(BOOTSTRAP);
      const roles = new Set(seen.map((url) => new URL(url).hostname.split(".")[1]));
      expect([...roles].sort()).toEqual(["grader", "student"]);
    });

    /** Grades with all host frames loaded from `url`. */
    async function gradeFrom(url: string): Promise<JobResult> {
      const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
      const hosts = new BrowserGrader({ sandbox, bootstrap: url });
      try {
        const source = await commands.exampleSubmission(EXAMPLE, "good.exs");
        return await hosts.grade(fib, "good.exs", source);
      } finally {
        hosts.close();
      }
    }

    it("loads host frames from a site that only the page may embed", async () => {
      const own = pattern("own").replace("/dp-wasm/", "/own-");
      expect((await gradeFrom(own)).score).toBe(2);
    });

    it("runs nothing in a bootstrap document that isn't in a sandboxed frame", async () => {
      const frame = document.createElement("iframe");
      frame.src = pattern("attacker").replace("{id}", "embedded");
      const messages: unknown[] = [];
      const onMessage = (event: MessageEvent) => {
        if (event.source === frame.contentWindow) messages.push(event.data);
      };
      addEventListener("message", onMessage);
      try {
        const loaded = new Promise((resolve) => {
          frame.addEventListener("load", resolve);
        });
        document.body.append(frame);
        await loaded;
        // As a parent that gives it code would.
        const code = new Blob(["parent.postMessage('ran', '*');"], { type: "text/javascript" });
        const entry = "https://dp-wasm.invalid/attack.js";
        frame.contentWindow?.postMessage(
          { type: "dp-wasm:load", files: new Map([[entry, code]]), entry },
          "*",
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        expect(messages).toEqual([
          { type: "dp-wasm:failed", detail: "a bootstrap document runs only in a sandboxed frame" },
        ]);
      } finally {
        removeEventListener("message", onMessage);
        frame.remove();
      }
    });

    it("refuses a bootstrap document of another version", async () => {
      const result = await gradeFrom(`${location.origin}/stale-bootstrap.html`);
      expect(result.status).toBe("infrastructure_error");
      expect(result.error).toMatch(/another version's than the runner's/);
    });
  });
});
