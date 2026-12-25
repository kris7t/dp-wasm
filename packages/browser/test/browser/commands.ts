/**
 * Commands the runner's browser tests run in Node (see `config.ts`): bundling
 * an example's public graders with `dp-grade --bundle`, reading its
 * submissions, typing in the editor, and looking at the runner's sandbox frame from outside, through
 * Playwright and the Chrome DevTools Protocol.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// The Playwright provider's context (`page`, `frame()`, `context`).
import type {} from "@vitest/browser-playwright";
import type { Frame, Page, Request } from "playwright";
import type { BrowserCommand } from "vitest/node";

import { example, servedExample } from "./packages.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    bundleExample(example: string): Promise<string>;
    exampleSubmission(example: string, name: string): Promise<string>;
    outOfProcessFrames(): Promise<string[]>;
    probeSandbox(): Promise<SandboxProbe>;
    loseSandbox(how: SandboxLoss): Promise<void>;
    watchRequests(): Promise<void>;
    requests(): Promise<string[]>;
    typeInEditor(text: string, press?: string[]): Promise<void>;
    editorTexts(selector: string): Promise<string[]>;
    hoverInEditor(text: string): Promise<void>;
  }
}

/** Bundles an example's public graders, and gives the path its manifest is served at. */
export const bundleExample: BrowserCommand<[example: string]> = (_context, name) =>
  servedExample(name);

/** The source of one of an example's submissions. */
export const exampleSubmission: BrowserCommand<[example: string, name: string]> = (
  _context,
  name,
  submission,
) => readFile(join(example(name), "submissions", submission), "utf8");

/** The URLs of the frames running in renderer processes of their own (Chromium only). */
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

/** What a probe of the sandbox frame found. */
export interface SandboxProbe {
  origin: string;
  isolated: boolean;
  /** Reading its parent's document: the error's name, if it fails. */
  parentDocument: string;
  /** Whether importing from the server failed. */
  importBlocked: boolean;
  /** Whether a request to the server with `XMLHttpRequest` failed. */
  xhrBlocked: boolean;
  csp: string | null;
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

/** The sandbox frame of the page's only runner. */
async function sandboxFrame(context: Parameters<BrowserCommand>[0]): Promise<Frame> {
  const [frame, ...others] = (await context.frame()).childFrames();
  if (frame === undefined || others.length > 0) throw new Error("expected one sandbox frame");
  return frame;
}

export const probeSandbox: BrowserCommand = async (context) =>
  (await sandboxFrame(context)).evaluate(probe(new URL(context.page.url()).origin));

/** Says its worker failed, or goes away without a word. */
export type SandboxLoss = "report-failure" | "navigate";

const losses: Record<SandboxLoss, string> = {
  "report-failure": `window.parent.postMessage({ type: "dp-wasm:failed", detail: "test" }, "*")`,
  navigate: "location.reload()",
};

/** Loses the sandbox frame. */
export const loseSandbox: BrowserCommand<[how: SandboxLoss]> = async (context, how) => {
  await (await sandboxFrame(context)).evaluate(losses[how]);
};

let watching: (() => Promise<string[]>) | undefined;

/** What tells that the requests before it were reported. */
const REPORTED = "/dp-wasm/manifest.json?reported";

/**
 * Waits until Playwright has reported the requests made so far, which it may
 * do after they are done: it reports another only after them.
 */
async function requestsReported(page: Page): Promise<void> {
  await Promise.all([
    page.waitForRequest((request) => request.url().endsWith(REPORTED)),
    page.evaluate((url) => fetch(url).then((response) => response.text()), REPORTED),
  ]);
}

/** Starts watching the HTTP(S) requests of any frame or worker; `requests` ends it. */
export const watchRequests: BrowserCommand = async ({ page }) => {
  if (watching !== undefined) throw new Error("already watching");
  await requestsReported(page);
  // Requests the CSP blocked count as attempts, not requests.
  const requests = new Set<Request>();
  const onRequest = (request: Request) => {
    const url = request.url();
    if (/^https?:/.test(url) && !url.endsWith(REPORTED)) requests.add(request);
  };
  const onFailed = (request: Request) => {
    if (request.failure()?.errorText === "csp") requests.delete(request);
  };
  page.on("request", onRequest);
  page.on("requestfailed", onFailed);
  watching = async () => {
    await requestsReported(page);
    page.off("request", onRequest);
    page.off("requestfailed", onFailed);
    return [...requests].map((request) => request.url());
  };
};

export const requests: BrowserCommand = async () => {
  const stop = watching;
  watching = undefined;
  if (stop === undefined) throw new Error("not watching");
  return stop();
};

/**
 * Types `text` in the editor where the cursor is, after `press`ing keys,
 * through Playwright, whose keys are trusted events. Shortcuts take
 * `ControlOrMeta`: CodeMirror's use Cmd on macOS.
 */
export const typeInEditor: BrowserCommand<[text: string, press?: string[]]> = async (
  context,
  text,
  press = [],
) => {
  const content = (await context.frame()).locator(".cm-content");
  await content.focus();
  for (const key of press) await context.page.keyboard.press(key);
  await context.page.keyboard.type(text);
};

/** Waits for what `selector` selects in the test page, and gives the texts. */
export const editorTexts: BrowserCommand<[selector: string]> = async (context, selector) => {
  const found = (await context.frame()).locator(selector);
  await found.first().waitFor({ timeout: 20_000 });
  return found.allInnerTexts();
};

/** Hovers where `text` is last in the editor. */
export const hoverInEditor: BrowserCommand<[text: string]> = async (context, text) => {
  const content = (await context.frame()).locator(".cm-content");
  const position = await content.evaluate((element, text) => {
    const box = element.getBoundingClientRect();
    const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let found: { x: number; y: number } | undefined;
    while (nodes.nextNode()) {
      const start = nodes.currentNode.textContent?.lastIndexOf(text) ?? -1;
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(nodes.currentNode, start);
      range.setEnd(nodes.currentNode, start + text.length);
      const at = range.getBoundingClientRect();
      found = { x: at.x + at.width / 2 - box.x, y: at.y + at.height / 2 - box.y };
    }
    return found;
  }, text);
  if (position === undefined) throw new Error(`no ${text} in the editor`);
  await content.hover({ position });
};
