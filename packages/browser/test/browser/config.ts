/**
 * The Vitest config of a runtime's runner tests (`npm run test:browser`), in
 * the Chromium that Playwright downloads (`npx playwright install --no-shell
 * chromium`). Not its headless shell: that runs sandboxed frames in their
 * embedder's process, which the tests check that Chromium doesn't.
 * The tests run in the page, as its embedder would, against a sandbox built
 * with the runtimes given; `commands.ts` runs in Node.
 */
import { fileURLToPath } from "node:url";

import { playwright } from "@vitest/browser-playwright";
import { defaultClientConditions } from "vite";
import type { BrowserCommand } from "vitest/node";
import { defineConfig, type ViteUserConfig } from "vitest/config";

import { bootstrapDocument } from "@dp-wasm/browser";
import {
  BOOTSTRAP_HEADERS,
  type BrowserRuntimeBuild,
  ISOLATION_HEADERS,
} from "@dp-wasm/browser/build";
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
          // A bootstrap document that only the page's origin may embed.
          server.middlewares.use("/own-bootstrap.html", (req, res) => {
            const headers = {
              ...BOOTSTRAP_HEADERS,
              "Content-Security-Policy": `frame-ancestors http://localhost:${String(req.socket.localPort)}`,
            };
            for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
            res.end(bootstrapDocument());
          });
          // A bootstrap document of another version of the runner.
          server.middlewares.use("/stale-bootstrap.html", (_req, res) => {
            for (const [name, value] of Object.entries(BOOTSTRAP_HEADERS))
              res.setHeader(name, value);
            res.end(bootstrapDocument().replaceAll("const ORIGIN = ", "const ORIGIN  = "));
          });
        },
      },
    ],
    // Workspace packages run from source.
    resolve: { conditions: ["source", ...defaultClientConditions] },
    optimizeDeps: { include: dependencies },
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
        // The host frames are hidden: a screenshot shows an empty page.
        screenshotFailures: false,
        provider: playwright({ launchOptions: { channel: "chromium" } }),
        instances: [{ browser: "chromium" }],
        commands: { ...runnerCommands, ...commands },
      },
    },
  });
}
