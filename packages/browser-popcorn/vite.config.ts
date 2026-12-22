/**
 * A page to try the editor on (`npm run dev:editor`): the Fibonacci example,
 * with its public tests. Its frames load from bootstrap URLs under
 * `*.localhost`, as deployments' do from their domains.
 */
import { fileURLToPath } from "node:url";

import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";
import { ISOLATION_HEADERS } from "@dp-wasm/browser/build";
import { sandboxFilesPlugin } from "@dp-wasm/browser/build/vite";
import { defaultClientConditions, defineConfig } from "vite";

import { servedExample, servePackages } from "../browser/test/browser/packages.ts";

export default defineConfig({
  root: fileURLToPath(new URL("dev/", import.meta.url)),
  plugins: [
    sandboxFilesPlugin({ runtimes: [popcornBrowserRuntime()] }),
    {
      name: "dp-wasm:dev-package",
      configureServer(server) {
        server.middlewares.use("/test-packages/", (req, res, next) => {
          servedExample("elixir/fib")
            .then(() => servePackages(req, res, next))
            .catch(next);
        });
      },
    },
  ],
  resolve: { conditions: ["source", ...defaultClientConditions] },
  server: { headers: { ...ISOLATION_HEADERS } },
});
