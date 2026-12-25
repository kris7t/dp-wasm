/** Popcorn's commands, besides the runner tests' (see `vitest.config.ts`). */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defaultBundleUrl, languageBundleUrl } from "@dp-wasm/runtime-popcorn";
import type { BrowserCommand } from "vitest/node";

declare module "vitest/browser" {
  interface BrowserCommands {
    popcornBundleCooked(): Promise<boolean>;
    languageBundleCooked(): Promise<boolean>;
  }
}

export const popcornBundleCooked: BrowserCommand = () =>
  existsSync(fileURLToPath(defaultBundleUrl));

export const languageBundleCooked: BrowserCommand = () =>
  existsSync(fileURLToPath(languageBundleUrl));
