/**
 * A page to try the Prolog editor on (`npm run dev:editor:prolog`), with the
 * Fibonacci example's public tests, which the `dev` script bundles.
 */
import { fileURLToPath } from "node:url";

import { ISOLATION_HEADERS } from "@dp-wasm/browser/build";
import { sandboxFilesPlugin } from "@dp-wasm/browser/build/vite";
import { swiplBrowserRuntime } from "@dp-wasm/browser-swipl/build";
import { defaultClientConditions, defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL("dev/", import.meta.url)),
  publicDir: fileURLToPath(new URL("dist/dev/", import.meta.url)),
  plugins: [sandboxFilesPlugin({ runtimes: [swiplBrowserRuntime()] })],
  // Workspace packages run from source.
  resolve: { conditions: ["source", ...defaultClientConditions] },
  server: { headers: { ...ISOLATION_HEADERS } },
});
