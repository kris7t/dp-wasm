/**
 * Building the in-browser runner with Popcorn (see `sandboxFilesPlugin`):
 * its module, and the cooked bundle's files (`npm run build:bundle`).
 */
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type BrowserRuntimeBuild,
  MEDIA_TYPES,
  type SandboxFile,
} from "../../browser/build/vite-plugin.ts";
import { POPCORN_DIR } from "../src/index.ts";

const bundle = fileURLToPath(new URL("../../runtime-popcorn/bundle/", import.meta.url));

export function popcornBrowserRuntime(): BrowserRuntimeBuild {
  return {
    module: fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    // The bundle's files, without its precompressed copies.
    async files() {
      const entries = await readdir(bundle, { recursive: true, withFileTypes: true });
      const files = entries.filter(
        (entry) => entry.isFile() && ![".br", ".gz"].includes(extname(entry.name)),
      );
      return Promise.all(
        files.map(async (entry): Promise<[string, SandboxFile]> => {
          const file = join(entry.parentPath, entry.name);
          const path = POPCORN_DIR + relative(bundle, file).split(sep).join("/");
          const type = MEDIA_TYPES[extname(file)] ?? "application/octet-stream";
          return [path, { type, bytes: await readFile(file) }];
        }),
      );
    },
  };
}
