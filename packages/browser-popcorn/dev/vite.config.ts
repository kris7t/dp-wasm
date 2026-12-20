/**
 * Development server for the in-browser runner with Popcorn (`npm run dev
 * -w @dp-wasm/browser-popcorn`). The page is cross-origin isolated (COOP
 * `same-origin`, COEP `require-corp`), since Popcorn needs
 * `SharedArrayBuffer`, and serves the sandboxes' files under `/dp-wasm/`.
 */
import { fileURLToPath } from "node:url";

import { defaultClientConditions, defineConfig } from "vite";

import { ISOLATION_HEADERS } from "@dp-wasm/browser/build";
import { sandboxFilesPlugin } from "@dp-wasm/browser/build/vite";
import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Workspace packages run from source.
  resolve: { conditions: ["source", ...defaultClientConditions] },
  server: { host: "localhost", headers: { ...ISOLATION_HEADERS } },
  plugins: [sandboxFilesPlugin({ runtimes: [popcornBrowserRuntime()] })],
});
