/**
 * Commands the runner's browser tests run in Node (see `config.ts`): bundling
 * an example's public graders with `dp-grade --bundle`, reading its
 * submissions, and looking at the runner's frames from outside, through
 * Playwright and the Chrome DevTools Protocol.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// The Playwright provider's context (`page`, `frame()`, `context`).
import type {} from "@vitest/browser-playwright";
import type { Frame, Request } from "playwright";
import type { BrowserCommand } from "vitest/node";

import { packages } from "./packages.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    bundleExample(example: string): Promise<string>;
    exampleSubmission(example: string, name: string): Promise<string>;
    outOfProcessFrames(): Promise<string[]>;
    watchHostFrames(watch: HostWatch): Promise<void>;
    hostFrames(): Promise<WatchedHostFrames>;
    setCookies(urls: string[]): Promise<void>;
  }
}

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const dpGrade = fileURLToPath(new URL("../../../cli/src/main.ts", import.meta.url));

/** An example assignment, by its path under `examples/` (such as `elixir/fib`). */
function example(name: string): string {
  if (!/^[a-z]+\/[a-z-]+$/.test(name)) throw new Error(`not an example: ${name}`);
  return join(examples, name);
}

const bundled = new Map<string, Promise<string>>();

/**
 * Bundles an example's public graders with `dp-grade --bundle`, once, and
 * gives the path its manifest is served at.
 */
export const bundleExample: BrowserCommand<[example: string]> = (_context, name) => {
  let path = bundled.get(name);
  if (path === undefined) {
    path = (async () => {
      const dir = join(await packages, name);
      const run = promisify(execFile);
      await run(process.execPath, ["--conditions=source", dpGrade, example(name), "--bundle", dir]);
      return `/test-packages/${name}/manifest.json`;
    })();
    bundled.set(name, path);
  }
  return path;
};

/** The source of one of an example's submissions. */
export const exampleSubmission: BrowserCommand<[example: string, name: string]> = (
  _context,
  name,
  submission,
) => readFile(join(example(name), "submissions", submission), "utf8");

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
  /** The `Cookie` and `Referer` headers they sent, as `url: name`. */
  credentials: string[];
}

// Strings, not functions: Vitest's transform rewrites a function's dynamic
// `import()` before Playwright would send it.
const probe = (origin: string) => `(async (origin) => {
  // A frame from a bootstrap URL has its policy once its parent answers.
  const policy = () => document.querySelector('meta[http-equiv="Content-Security-Policy"]');
  for (let tries = 0; policy() === null && tries < 250; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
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
    csp: policy()?.content ?? null,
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
    const credentials = await Promise.all(
      [...requests].map(async (request) => {
        const headers = await request.allHeaders();
        const sent = ["cookie", "referer"].filter((name) => name in headers);
        return sent.map((name) => `${request.url()}: ${name}`);
      }),
    );
    return {
      count,
      requests: urls,
      credentials: credentials.flat(),
      ...(probed && { probe: probed }),
    };
  };
};

/** Sets a cookie for each of `urls`' sites, which it would send to them from any page. */
export const setCookies: BrowserCommand<[urls: string[]]> = async ({ context }, urls) => {
  await context.addCookies(
    urls.map((url) => ({
      name: "session",
      value: "secret",
      domain: `.${new URL(url).hostname}`,
      path: "/",
      secure: true,
      sameSite: "None" as const,
    })),
  );
};

export const hostFrames: BrowserCommand = async () => {
  const stop = watching;
  watching = undefined;
  if (stop === undefined) throw new Error("not watching");
  return stop();
};
