/** Popcorn's commands, besides the runner tests' (see `vitest.config.ts`). */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defaultBundleUrl, languageBundleUrl } from "@dp-wasm/runtime-popcorn";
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

/** Hovers the last token with `text`. */
export const hoverInEditor: BrowserCommand<[text: string]> = async (context, text) => {
  const frame = await context.frame();
  await frame.locator(".cm-line span", { hasText: text }).last().hover();
};
