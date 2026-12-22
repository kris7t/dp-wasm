/**
 * Building the in-browser runner with Popcorn (see `@dp-wasm/browser/build`):
 * its module, and the cooked bundle's files (`npm run build:bundle`), the
 * same files Popcorn VMs load in Node.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { POPCORN_DIR, POPCORN_LANGUAGE_DIR } from "@dp-wasm/browser-popcorn";
import { type BrowserRuntimeBuild, MEDIA_TYPES, type SandboxFile } from "@dp-wasm/browser/build";
import { defaultBundleUrl, languageBundleUrl, RUNTIME_ID } from "@dp-wasm/runtime-popcorn";

export function popcornBrowserRuntime(): BrowserRuntimeBuild {
  return {
    id: RUNTIME_ID,
    module: "@dp-wasm/browser-popcorn",
    editor: "@dp-wasm/browser-popcorn/editor",
    // The grader script's module, and each module of its included files.
    graderFiles: { artifact: ".beam", module: ".beam" },
    files: () => bundleFiles(fileURLToPath(defaultBundleUrl), POPCORN_DIR),
    // Cooked separately (`npm run build:bundle:language`): the editor does
    // without if it wasn't.
    languageFiles: () => {
      const bundle = fileURLToPath(languageBundleUrl);
      return existsSync(bundle)
        ? bundleFiles(bundle, POPCORN_LANGUAGE_DIR)
        : Promise.resolve<[string, SandboxFile][]>([]);
    },
  };
}

/** A cooked bundle's files, under `dir`, without its precompressed copies. */
async function bundleFiles(bundle: string, dir: string): Promise<[string, SandboxFile][]> {
  const entries = await readdir(bundle, { recursive: true, withFileTypes: true });
  const files = entries.filter(
    (entry) => entry.isFile() && ![".br", ".gz"].includes(extname(entry.name)),
  );
  return Promise.all(
    files.map(async (entry): Promise<[string, SandboxFile]> => {
      const file = join(entry.parentPath, entry.name);
      const path = dir + relative(bundle, file).split(sep).join("/");
      const type = MEDIA_TYPES[extname(file)] ?? "application/octet-stream";
      return [path, { type, bytes: await readFile(file) }];
    }),
  );
}
