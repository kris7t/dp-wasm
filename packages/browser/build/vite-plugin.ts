/**
 * Serves the files the runner's sandboxes are given (see `src/sandbox.ts`
 * and `src/files.ts`) from the page's own origin: the runner's entry
 * modules, built here with the browser runtimes it is configured with, and
 * the files those runtimes' VMs need. The page fetches them and hands them
 * down; the sandboxes themselves make no requests, so these responses need
 * no CORS headers, and get none.
 */
import { extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { build, defaultClientConditions, type Plugin, type Rolldown } from "vite";

import { ENTRIES, type FileManifest } from "../src/files.ts";

export interface SandboxFile {
  type: string;
  bytes: Uint8Array;
}

/**
 * A browser runtime, as the runner is built with it: the module whose
 * default export is its `BrowserRuntime`, built into the host worker, and
 * the files its VMs need, by path (under the sandbox's origin).
 */
export interface BrowserRuntimeBuild {
  /** Absolute path of the module. */
  module: string;
  files(): Promise<Iterable<[path: string, file: SandboxFile]>>;
}

export interface SandboxFilesOptions {
  runtimes: readonly BrowserRuntimeBuild[];
  /** Where the manifest and the files are served; `/dp-wasm/` by default. */
  base?: string;
}

/** Media types by extension, for runtimes listing their files. */
export const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".tar": "application/x-tar",
});

/**
 * What the page must send: cross-origin isolation, since runtimes may need
 * `SharedArrayBuffer` (Popcorn does).
 */
export const ISOLATION_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
});

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const packagesDir = fileURLToPath(new URL("../../", import.meta.url));
const HOST_WORKER = "\0dp-wasm:host-worker";

/**
 * The runner's entry modules, built as ES modules; the host worker's is
 * generated, to serve `runtimes`. Shared code goes into chunks they import
 * by relative URL, which the sandbox's module loader resolves to the chunks
 * given.
 */
async function entryFiles(
  runtimes: readonly BrowserRuntimeBuild[],
): Promise<[string, SandboxFile][]> {
  const name = (path: string) => path.replace(/^sandbox\//, "").replace(/\.js$/, "");
  const input = {
    [name(ENTRIES.coordinator)]: join(packageDir, "src/entries/coordinator.ts"),
    [name(ENTRIES.hostFrame)]: join(packageDir, "src/entries/host-frame.ts"),
    [name(ENTRIES.hostWorker)]: HOST_WORKER,
  };
  const hostWorker = [
    `import { serveHostWorker } from ${JSON.stringify(join(packageDir, "src/host.ts"))};`,
    ...runtimes.map(
      (runtime, index) => `import runtime${String(index)} from ${JSON.stringify(runtime.module)};`,
    ),
    `serveHostWorker([${runtimes.map((_, index) => `runtime${String(index)}`).join(", ")}]);`,
  ].join("\n");
  const result = await build({
    configFile: false,
    logLevel: "warn",
    root: packageDir,
    resolve: { conditions: ["source", ...defaultClientConditions] },
    plugins: [
      {
        name: "dp-wasm:host-worker-entry",
        resolveId: (id) => (id === HOST_WORKER ? id : undefined),
        load: (id) => (id === HOST_WORKER ? hostWorker : undefined),
      },
    ],
    build: {
      write: false,
      minify: false,
      target: "esnext",
      copyPublicDir: false,
      modulePreload: false,
      rolldownOptions: {
        input,
        preserveEntrySignatures: "strict",
        output: { format: "es", entryFileNames: "[name].js", chunkFileNames: "[name]-[hash].js" },
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
  const encoder = new TextEncoder();
  return outputs.flatMap(({ output }) =>
    output.map((item): [string, SandboxFile] =>
      item.type === "chunk"
        ? [
            `sandbox/${item.fileName}`,
            { type: "text/javascript", bytes: encoder.encode(item.code) },
          ]
        : [
            `sandbox/${item.fileName}`,
            {
              type: MEDIA_TYPES[extname(item.fileName)] ?? "application/octet-stream",
              bytes: typeof item.source === "string" ? encoder.encode(item.source) : item.source,
            },
          ],
    ),
  );
}

async function sandboxFiles(
  runtimes: readonly BrowserRuntimeBuild[],
): Promise<Map<string, SandboxFile>> {
  const [entries, ...others] = await Promise.all([
    entryFiles(runtimes),
    ...runtimes.map(async (runtime) => [...(await runtime.files())]),
  ]);
  const files = new Map<string, SandboxFile>();
  for (const [path, file] of [...entries, ...others.flat()]) {
    if (files.has(path)) throw new Error(`two files for ${path}`);
    files.set(path, file);
  }
  return files;
}

/** Serves the sandboxes' files and their manifest (`<base>manifest.json`). */
export function sandboxFilesPlugin(options: SandboxFilesOptions): Plugin {
  const base = options.base ?? "/dp-wasm/";
  let files: Promise<Map<string, SandboxFile>> | undefined;
  return {
    name: "dp-wasm:sandbox-files",
    configureServer(server) {
      // Built again after any change to the packages.
      server.watcher.add(packagesDir);
      server.watcher.on("change", (file) => {
        if (file.startsWith(packagesDir) && !file.includes(`${sep}node_modules${sep}`)) {
          files = undefined;
        }
      });
      server.middlewares.use(base, (req, res, next) => {
        const path = new URL(req.url ?? "/", "http://localhost").pathname.slice(1);
        files ??= sandboxFiles(options.runtimes);
        const current = files;
        current.then(
          (all) => {
            if (path === "manifest.json") {
              const manifest: FileManifest = {
                files: [...all].map(([path, { type }]) => ({ path, type })),
              };
              res.setHeader("Content-Type", "application/json");
              res.setHeader("Cache-Control", "no-store");
              res.end(JSON.stringify(manifest));
              return;
            }
            const file = all.get(path);
            if (file === undefined) {
              next();
              return;
            }
            res.setHeader("Content-Type", file.type);
            res.setHeader("Cache-Control", "no-store");
            res.end(file.bytes);
          },
          (error: unknown) => {
            if (files === current) files = undefined;
            next(error);
          },
        );
      });
    },
  };
}
