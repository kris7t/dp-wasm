/** Popcorn's commands, besides the runner tests' (see `vitest.config.ts`). */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defaultBundleUrl, languageBundleUrl } from "@dp-wasm/runtime-popcorn";
import type { Frame } from "playwright";
import type { BrowserCommand } from "vitest/node";

declare module "vitest/browser" {
  interface BrowserCommands {
    popcornBundleCooked(): Promise<boolean>;
    languageBundleCooked(): Promise<boolean>;
    typeInEditor(text: string, press?: string[]): Promise<void>;
    editorTexts(selector: string): Promise<string[]>;
    hoverInEditor(text: string): Promise<void>;
  }
}

export const popcornBundleCooked: BrowserCommand = () =>
  existsSync(fileURLToPath(defaultBundleUrl));

export const languageBundleCooked: BrowserCommand = () =>
  existsSync(fileURLToPath(languageBundleUrl));

/**
 * The editor's frame, which the test can't reach into, driven through
 * Playwright: types `text` where the cursor is, after `press`ing keys.
 */
export const typeInEditor: BrowserCommand<[text: string, press?: string[]]> = async (
  context,
  text,
  press = [],
) => {
  const content = (await editorFrame(context)).locator(".cm-content");
  await content.focus();
  for (const key of press) await context.page.keyboard.press(key);
  await context.page.keyboard.type(text);
};

/** Waits for what `selector` selects in the editor's frame, and gives the texts. */
export const editorTexts: BrowserCommand<[selector: string]> = async (context, selector) => {
  const found = (await editorFrame(context)).locator(selector);
  await found.first().waitFor({ timeout: 20_000 });
  return found.allInnerTexts();
};

/** Hovers the last token with `text`. */
export const hoverInEditor: BrowserCommand<[text: string]> = async (context, text) => {
  const frame = await editorFrame(context);
  await frame.locator(".cm-line span", { hasText: text }).last().hover();
};

/** The workbench's frame: the test page's child with the editor. */
async function editorFrame(context: Parameters<BrowserCommand>[0]): Promise<Frame> {
  const tester = await context.frame();
  for (const frame of tester.childFrames()) {
    if ((await frame.locator(".cm-content").count()) > 0) return frame;
  }
  throw new Error("no editor");
}
