/**
 * A page to try the Elixir editor on (`npm run dev:editor:elixir`), with the
 * Fibonacci example's public tests, which the `dev` script bundles.
 */
import { fileURLToPath } from "node:url";

import { ISOLATION_HEADERS } from "@dp-wasm/browser/build";
import { sandboxFilesPlugin } from "@dp-wasm/browser/build/vite";
import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";
import { defaultClientConditions, defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL("dev/", import.meta.url)),
  publicDir: fileURLToPath(new URL("dist/dev/", import.meta.url)),
  plugins: [sandboxFilesPlugin({ runtimes: [popcornBrowserRuntime()] })],
  // Workspace packages run from source.
  resolve: { conditions: ["source", ...defaultClientConditions] },
  server: { headers: { ...ISOLATION_HEADERS } },
});
