/**
 * Commands the tests run in Node (see `vitest.config.ts`): reading the
 * example, and looking at the runner's frames from outside, through
 * Playwright and the Chrome DevTools Protocol.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { defaultBundleUrl } from "@dp-wasm/runtime-popcorn";
// The Playwright provider's context (`page`, `frame()`, `context`).
import type {} from "@vitest/browser-playwright";
import type { Frame, Request } from "playwright";
import type { BrowserCommand } from "vitest/node";

import { packages } from "./packages.ts";

const example = fileURLToPath(new URL("../../../../examples/elixir/fib/", import.meta.url));
const dpGrade = fileURLToPath(new URL("../../../cli/src/main.ts", import.meta.url));

export const popcornBundleCooked: BrowserCommand = () =>
  existsSync(fileURLToPath(defaultBundleUrl));

let bundled: Promise<string> | undefined;

/**
 * Bundles the example's public grader with `dp-grade --bundle`, once, and
 * gives the path its manifest is served at.
 */
export const bundleExample: BrowserCommand = () => {
  bundled ??= (async () => {
    const dir = join(await packages, "fib");
    const run = promisify(execFile);
    await run(process.execPath, ["--conditions=source", dpGrade, example, "--bundle", dir]);
    return "/test-packages/fib/manifest.json";
  })();
  return bundled;
};

/** The source of one of the example's submissions. */
export const exampleSubmission: BrowserCommand<[name: string]> = (_context, name) =>
  readFile(join(example, "submissions", name), "utf8");

/** The URLs of the frames running in renderer processes of their own. */
export const outOfProcessFrames: BrowserCommand = async ({ context }) => {
  const browser = context.browser();
  if (browser === null) throw new Error("no browser");
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    return targetInfos.filter((target) => target.type === "iframe").map((target) => target.url);
  } finally {
    await cdp.detach();
  }
};

/**
 * What to do with the host frames started while watching: count them,
 * probe the first, or lose it once its worker runs (and so has its port).
 */
export type HostWatch = "count" | "probe" | "report-failure" | "navigate";

/** What a probe of a host frame found. */
export interface HostProbe {
  origin: string;
  isolated: boolean;
  /** Whether its parent is the coordinator's frame, not the page. */
  nested: boolean;
  /** Reading its parent's document: the error's name, if it fails. */
  parentDocument: string;
  /** Whether importing from the server failed. */
  importBlocked: boolean;
  /** Whether a request to the server with `XMLHttpRequest` failed. */
  xhrBlocked: boolean;
  csp: string | null;
}

export interface WatchedHostFrames {
  count: number;
  probe?: HostProbe;
  /** HTTP(S) requests any frame or worker made while watching, but those the CSP blocked. */
  requests: string[];
}

// Strings, not functions: Vitest's transform rewrites a function's dynamic
// `import()` before Playwright would send it.
const probe = (origin: string) => `(async (origin) => {
  let parentDocument;
  try {
    parentDocument = "readable (" + typeof window.parent.document + ")";
  } catch (error) {
    parentDocument = error.name;
  }
  const fails = async (attempt) => {
    try {
      await attempt();
      return false;
    } catch {
      return true;
    }
  };
  return {
    origin: self.origin,
    isolated: crossOriginIsolated,
    nested: window.parent !== window.top,
    parentDocument,
    importBlocked: await fails(() => import(origin + "/dp-wasm/manifest.json")),
    xhrBlocked: await fails(async () => {
      const request = new XMLHttpRequest();
      request.open("GET", origin + "/", false);
      request.send();
    }),
    csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null,
  };
})(${JSON.stringify(origin)})`;

const losses: Record<"report-failure" | "navigate", string> = {
  "report-failure": `window.parent.postMessage({ type: "dp-wasm:host-failed", detail: "test" }, "*")`,
  navigate: "location.reload()",
};

let watching: (() => Promise<WatchedHostFrames>) | undefined;

/** Starts watching the host frames (see {@link HostWatch}); `hostFrames` ends it. */
export const watchHostFrames: BrowserCommand<[watch: HostWatch]> = async (context, watch) => {
  if (watching !== undefined) throw new Error("already watching");
  const { page } = context;
  const tester = await context.frame();
  const origin = new URL(page.url()).origin;
  let count = 0;
  let action: Promise<unknown> | undefined;
  const onFrame = (frame: Frame) => {
    // The coordinator's frame is the test page's; host frames are its.
    if (frame.parentFrame()?.parentFrame() !== tester) return;
    count++;
    if (action !== undefined || watch === "count") return;
    action =
      watch === "probe"
        ? frame.evaluate(probe(origin))
        : page.waitForEvent("worker").then(() => frame.evaluate(losses[watch]));
  };
  // Requests the CSP blocked count as attempts, not requests.
  const requests = new Set<Request>();
  const onRequest = (request: Request) => {
    if (/^https?:/.test(request.url())) requests.add(request);
  };
  const onFailed = (request: Request) => {
    if (request.failure()?.errorText === "csp") requests.delete(request);
  };
  page.on("framenavigated", onFrame);
  page.on("request", onRequest);
  page.on("requestfailed", onFailed);
  watching = async () => {
    page.off("framenavigated", onFrame);
    page.off("request", onRequest);
    page.off("requestfailed", onFailed);
    const probed = watch === "probe" ? ((await action) as HostProbe) : (await action, undefined);
    const urls = [...requests].map((request) => request.url());
    return { count, requests: urls, ...(probed && { probe: probed }) };
  };
};

export const hostFrames: BrowserCommand = async () => {
  const stop = watching;
  watching = undefined;
  if (stop === undefined) throw new Error("not watching");
  return stop();
};
