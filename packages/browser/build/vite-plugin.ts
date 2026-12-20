/**
 * Serves the sandbox files (see `sandbox.ts`) in development, from the
 * page's own origin, as `npm run build:sandbox` would write them but
 * uncompressed, and built again after any change to the packages. The page
 * fetches them and hands them down; the sandboxes themselves make no
 * requests, so these responses need no CORS headers, and get none.
 */
import { sep } from "node:path";
import { fileURLToPath } from "node:url";

import { BOOTSTRAP_PATH, type SandboxManifest } from "@dp-wasm/browser";
import type { Plugin } from "vite";

import { buildSandbox } from "./sandbox.ts";
import {
  BOOTSTRAP_HEADERS,
  type BrowserRuntimeBuild,
  type StaticDirectory,
} from "./static-files.ts";

export interface SandboxFilesOptions {
  runtimes: readonly BrowserRuntimeBuild[];
  /** Where the manifest and the files are served; `/dp-wasm/` by default. */
  base?: string;
}

const packagesDir = fileURLToPath(new URL("../../", import.meta.url));

/** Serves the sandbox files and their manifest (`<base>manifest.json`). */
export function sandboxFilesPlugin(options: SandboxFilesOptions): Plugin {
  const base = options.base ?? "/dp-wasm/";
  let sandbox: Promise<StaticDirectory<SandboxManifest>> | undefined;
  return {
    name: "dp-wasm:sandbox-files",
    configureServer(server) {
      server.watcher.add(packagesDir);
      server.watcher.on("change", (file) => {
        if (file.startsWith(packagesDir) && !file.includes(`${sep}node_modules${sep}`)) {
          sandbox = undefined;
        }
      });
      server.middlewares.use(base, (req, res, next) => {
        const path = new URL(req.url ?? "/", "http://localhost").pathname.slice(1);
        sandbox ??= buildSandbox(options.runtimes);
        const current = sandbox;
        current.then(
          ({ manifest, files }) => {
            const bytes =
              path === "manifest.json"
                ? new TextEncoder().encode(JSON.stringify(manifest))
                : files.get(path);
            if (bytes === undefined) {
              next();
              return;
            }
            res.setHeader("Cache-Control", "no-store");
            if (path === BOOTSTRAP_PATH) {
              for (const [name, value] of Object.entries(BOOTSTRAP_HEADERS))
                res.setHeader(name, value);
            }
            res.end(bytes);
          },
          (error: unknown) => {
            if (sandbox === current) sandbox = undefined;
            next(error);
          },
        );
      });
    },
  };
}
