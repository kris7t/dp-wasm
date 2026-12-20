/**
 * The in-browser runner's tests with Popcorn (`npm run test:browser`), in
 * the Chromium that Playwright downloads (`npx playwright install --no-shell
 * chromium`). Not its headless shell: that runs sandboxed frames in their
 * embedder's process, which the tests check that Chromium doesn't.
 * The tests run in the page, as its embedder would; `test/browser/commands.ts`
 * runs in Node, to bundle the example's grader with `dp-grade --bundle`, and
 * to look at the frames from outside.
 */
import { fileURLToPath } from "node:url";

import { playwright } from "@vitest/browser-playwright";
import { defaultClientConditions } from "vite";
import { defineConfig } from "vitest/config";

import { ISOLATION_HEADERS } from "@dp-wasm/browser/build";
import { sandboxFilesPlugin } from "@dp-wasm/browser/build/vite";
import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";
import * as commands from "./test/browser/commands.ts";
import { servePackages } from "./test/browser/packages.ts";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [
    sandboxFilesPlugin({ runtimes: [popcornBrowserRuntime()] }),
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
  server: { headers: { ...ISOLATION_HEADERS } },
  test: {
    include: ["test/browser/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    browser: {
      enabled: true,
      headless: true,
      // The frames are hidden: a screenshot shows an empty page.
      screenshotFailures: false,
      provider: playwright({ launchOptions: { channel: "chromium" } }),
      instances: [{ browser: "chromium" }],
      commands,
    },
  },
});
