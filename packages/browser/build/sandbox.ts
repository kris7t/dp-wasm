/**
 * Building the sandbox files (see `src/files.ts`): the runner's entry
 * modules, built with Vite for the browser runtimes given, and those
 * runtimes' files. The same for all assignments, so built once, ahead of
 * deployment (`npm run build:sandbox`), or served by the Vite plugin in
 * development.
 */
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

import { ENTRIES, type SandboxManifest } from "@dp-wasm/browser";
import { build, defaultClientConditions, type Rolldown } from "vite";

import {
  type BrowserRuntimeBuild,
  MEDIA_TYPES,
  type SandboxFile,
  sandboxDirectory,
  type StaticDirectory,
  writeStaticDirectory,
} from "./static-files.ts";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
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
  const input: Record<string, string> = {
    [name(ENTRIES.coordinator)]: "@dp-wasm/browser/entries/coordinator",
    [name(ENTRIES.hostWorker)]: HOST_WORKER,
  };
  for (const runtime of runtimes) {
    for (const [entry, module] of Object.entries(runtime.entries ?? {})) {
      if (entry in input) throw new Error(`two entry modules named ${entry}`);
      input[entry] = module;
    }
  }
  const hostWorker = [
    `import { serveHostWorker } from "@dp-wasm/browser/sandbox";`,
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
        name: "dp-wasm:host-worker",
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
        // Emscripten's glue has direct `eval`s (SWI-Prolog's JavaScript
        // interface): the sandboxes' CSP refuses them, whatever bundles them.
        onLog: (level, log, handler) => {
          if (log.code !== "EVAL") handler(level, log);
        },
        preserveEntrySignatures: "strict",
        output: { format: "es", entryFileNames: "[name].js", chunkFileNames: "[name]-[hash].js" },
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
  const encoder = new TextEncoder();
  return outputs.flatMap(({ output }) =>
    output.map((item): [string, SandboxFile] => [
      `sandbox/${item.fileName}`,
      item.type === "chunk"
        ? { type: "text/javascript", bytes: encoder.encode(item.code) }
        : {
            type: MEDIA_TYPES[extname(item.fileName)] ?? "application/octet-stream",
            bytes: typeof item.source === "string" ? encoder.encode(item.source) : item.source,
          },
    ]),
  );
}

/** The sandbox files for `runtimes`, as a static directory. */
export async function buildSandbox(
  runtimes: readonly BrowserRuntimeBuild[],
): Promise<StaticDirectory<SandboxManifest>> {
  const [entries, language, ...others] = await Promise.all([
    entryFiles(runtimes),
    Promise.all(runtimes.map(async (runtime) => [...((await runtime.languageFiles?.()) ?? [])])),
    ...runtimes.map(async (runtime) => [...(await runtime.files())]),
  ]);
  const files = new Map<string, SandboxFile>();
  for (const [path, file] of [...entries, ...language.flat(), ...others.flat()]) {
    if (files.has(path)) throw new Error(`two files for ${path}`);
    files.set(path, file);
  }
  return sandboxDirectory(
    files,
    runtimes.map((runtime, index) => ({
      id: runtime.id,
      paths: (others[index] ?? []).map(([path]) => path),
    })),
    new Set(language.flat().map(([path]) => path)),
  );
}

/** Builds the sandbox files for `runtimes` into `dir` (see `writeStaticDirectory`). */
export async function writeSandbox(
  dir: string,
  runtimes: readonly BrowserRuntimeBuild[],
): Promise<void> {
  await writeStaticDirectory(dir, await buildSandbox(runtimes));
}
