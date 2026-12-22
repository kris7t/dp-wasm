/**
 * The Vitest config of a runtime's runner tests (`npm run test:browser`), in
 * the Chromium that Playwright downloads (`npx playwright install --no-shell
 * chromium`), or the browser named by `TEST_BROWSER` (`firefox`, `webkit`).
 * Not Chromium's headless shell: that runs sandboxed frames in their
 * embedder's process, which the tests check that Chromium doesn't.
 * The tests run in the page, as its embedder would, against a sandbox built
 * with the runtimes given; `commands.ts` runs in Node.
 */
import { fileURLToPath } from "node:url";

import { playwright } from "@vitest/browser-playwright";
import { defaultClientConditions } from "vite";
import * as z from "zod";
import type { BrowserCommand } from "vitest/node";
import { defineConfig, type ViteUserConfig } from "vitest/config";

import { type BrowserRuntimeBuild, ISOLATION_HEADERS } from "@dp-wasm/browser/build";
import { sandboxFilesPlugin } from "@dp-wasm/browser/build/vite";
import * as runnerCommands from "./commands.ts";
import { servePackages } from "./packages.ts";

export interface RunnerTestOptions {
  /** The runtime package's directory: its tests are in `test/browser/`. */
  root: URL;
  runtimes: readonly BrowserRuntimeBuild[];
  /** The runtime's own commands, besides `commands.ts`'. */
  commands?: Record<string, BrowserCommand<never>>;
  /**
   * Dependencies of its tests that Vite doesn't find before they run: it
   * would reload the page once it does.
   */
  dependencies?: string[];
}

const browser = z
  .enum(["chromium", "firefox", "webkit"])
  .default("chromium")
  .parse(process.env["TEST_BROWSER"]);

export function runnerTestConfig(options: RunnerTestOptions): ViteUserConfig {
  const { root, runtimes, commands, dependencies = [] } = options;
  return defineConfig({
    root: fileURLToPath(root),
    plugins: [
      sandboxFilesPlugin({ runtimes }),
      {
        name: "dp-wasm:test-packages",
        configureServer(server) {
          server.middlewares.use("/test-packages/", (req, res, next) => {
            servePackages(req, res, next).catch(next);
          });
        },
      },
    ],
    // Workspace packages run from source.
    resolve: { conditions: ["source", ...defaultClientConditions] },
    optimizeDeps: { include: ["zod", ...dependencies] },
    server: { headers: { ...ISOLATION_HEADERS } },
    test: {
      include: ["test/browser/**/*.test.ts"],
      testTimeout: 60_000,
      hookTimeout: 120_000,
      // Test files share a browser, whose processes some tests look at.
      fileParallelism: false,
      browser: {
        enabled: true,
        headless: true,
        // The sandbox frame is hidden: a screenshot shows an empty page.
        screenshotFailures: false,
        provider: playwright(browser === "chromium" ? { launchOptions: { channel: browser } } : {}),
        instances: [{ browser }],
        commands: { ...runnerCommands, ...commands },
      },
    },
  });
}
