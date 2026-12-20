/**
 * The in-browser runner with Popcorn: the page client, the coordinator's and
 * the host frames, each a sandbox with an opaque origin that makes no
 * requests, and Popcorn's workers under the sandbox's runtime, grading with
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
    grader = await BrowserGrader.open({ sandbox });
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

  it("runs the coordinator's frame out of the page's process", async () => {
    // Chromium isolates sandboxed frames by default, grouped by site: the
    // host frames share the coordinator's process (see Browser mode).
    expect(await commands.outOfProcessFrames()).toEqual(["about:srcdoc"]);
  });

  it("runs VMs in host frames with opaque origins of their own, without network", async () => {
    const { result, hosts } = await watched("probe", "good.exs");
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

  describe("with bootstrap URLs", () => {
    // Each frame gets an origin of its own, under *.localhost.
    const pattern = (name: string) =>
      `${location.protocol}//{id}.${name}.localhost:${location.port}/dp-wasm/bootstrap.html`;
    const BOOTSTRAP =
      /^http:\/\/[0-9a-f]{20}\.(coordinator|student|grader)\.localhost:\d+\/dp-wasm\/bootstrap\.html$/;
    let isolated: BrowserGrader;

    beforeAll(async () => {
      const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
      isolated = await BrowserGrader.open({
        sandbox,
        bootstrap: {
          coordinator: pattern("coordinator"),
          student: pattern("student"),
          grader: pattern("grader"),
        },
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
        nested: true,
        parentDocument: "SecurityError",
        importBlocked: true,
        xhrBlocked: true,
        csp: "default-src 'none'; script-src blob: 'wasm-unsafe-eval'; worker-src blob:; frame-src 'none'; base-uri 'none'; form-action 'none'",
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

    it("runs the host frames out of the coordinator's process", async () => {
      const source = await commands.exampleSubmission(EXAMPLE, "good.exs");
      const isolation = { student: "process", grader: "process" } as const;
      const grading = { done: false };
      const graded = isolated.grade(fib, "good.exs", source, { isolation }).finally(() => {
        grading.done = true;
      });
      // Frames in processes of their own, as Chromium lists them, while
      // grading (the other runner's `srcdoc` frame too).
      const seen = new Set<string>();
      while (!grading.done) {
        for (const url of await commands.outOfProcessFrames()) {
          if (BOOTSTRAP.test(url)) seen.add(new URL(url).hostname.split(".")[1] ?? "");
        }
      }
      expect((await graded).score).toBe(2);
      expect([...seen].sort()).toEqual(["coordinator", "grader", "student"]);
    });

    it("loads host frames from them in a srcdoc coordinator's frame, which allows them", async () => {
      const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
      const hosts = await BrowserGrader.open({
        sandbox,
        bootstrap: { student: pattern("student"), grader: pattern("grader") },
      });
      try {
        const source = await commands.exampleSubmission(EXAMPLE, "good.exs");
        const result = await hosts.grade(fib, "good.exs", source);
        expect(result.status).toBe("graded");
        expect(result.score).toBe(2);
      } finally {
        hosts.close();
      }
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
          { type: "dp-wasm:load", files: new Map([[entry, code]]), entry, frameSrc: "'none'" },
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
      const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
      await expect(
        BrowserGrader.open({
          sandbox,
          bootstrap: { coordinator: `${location.origin}/stale-bootstrap.html` },
        }),
      ).rejects.toThrow(/another version's than the runner's/);
    });
  });
});
