/**
 * A page to try the editor on (`npm run dev:editor`): the Fibonacci example
 * of each runtime, with its public tests.
 */
import { fileURLToPath } from "node:url";

import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";
import { swiplBrowserRuntime } from "@dp-wasm/browser-swipl/build";
import { ISOLATION_HEADERS } from "@dp-wasm/browser/build";
import { sandboxFilesPlugin } from "@dp-wasm/browser/build/vite";
import { defaultClientConditions, defineConfig } from "vite";

import { servedExample, servePackages } from "../browser/test/browser/packages.ts";

export default defineConfig({
  root: fileURLToPath(new URL("dev/", import.meta.url)),
  plugins: [
    sandboxFilesPlugin({ runtimes: [popcornBrowserRuntime(), swiplBrowserRuntime()] }),
    {
      name: "dp-wasm:dev-package",
      configureServer(server) {
        server.middlewares.use("/test-packages/", (req, res, next) => {
          const example = req.url?.startsWith("/prolog/") ? "prolog/fib" : "elixir/fib";
          servedExample(example)
            .then(() => servePackages(req, res, next))
            .catch(next);
        });
      },
    },
  ],
  resolve: { conditions: ["source", ...defaultClientConditions] },
  server: { headers: { ...ISOLATION_HEADERS } },
});
