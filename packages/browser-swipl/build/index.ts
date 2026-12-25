/**
 * Building the in-browser runner with SWI-Prolog (see `@dp-wasm/browser/build`):
 * its module, its VMs' worker, and its files (`npm run build:swipl`), the
 * same files SWI-Prolog VMs load in Node.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import {
  SWIPL_DIR,
  SWIPL_FILES,
  SWIPL_LANGUAGE_DIR,
  SWIPL_LANGUAGE_FILES,
  SWIPL_WORKER,
} from "@dp-wasm/browser-swipl";
import { type BrowserRuntimeBuild, MEDIA_TYPES, type SandboxFile } from "@dp-wasm/browser/build";
import { SWIPL_RUNTIME, verifySwiplEngine } from "@dp-wasm/runtime-swipl";

const dist = new URL("../dist/", import.meta.resolve("@dp-wasm/runtime-swipl"));
const prolog = new URL("../prolog/", dist);
const upstream = new URL(".", import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));

export function swiplBrowserRuntime(): BrowserRuntimeBuild {
  return {
    id: SWIPL_RUNTIME.id,
    module: "@dp-wasm/browser-swipl",
    entries: { [SWIPL_WORKER]: "@dp-wasm/runtime-swipl/worker" },
    // The grader script's QLF, and one for each of its included files.
    graderFiles: { artifact: ".qlf", module: ".qlf" },
    async files() {
      const file = async (
        name: string,
        from: URL,
        type: string,
      ): Promise<[string, SandboxFile]> => [
        SWIPL_DIR + name,
        { type, bytes: await readFile(new URL(name, from)) },
      ];
      const binary = "application/octet-stream";
      const files = await Promise.all([
        // Patched to import its memory (see `scripts/prepare-wasm.mjs`).
        file(SWIPL_FILES.wasm, dist, MEDIA_TYPES[".wasm"] ?? binary),
        file(SWIPL_FILES.data, upstream, binary),
        file(SWIPL_FILES.grader, dist, binary),
        file(SWIPL_FILES.student, dist, binary),
      ]);
      // The page checks them against the sandbox's manifest; VMs' workers don't.
      const [[, wasm], [, data]] = files;
      await verifySwiplEngine(wasm.bytes, data.bytes);
      return files;
    },
    // Graders don't depend on them. The manual is there after `npm run build:manual`.
    async languageFiles() {
      const { runtime, manual, runtimeLicense, manualLicense } = SWIPL_LANGUAGE_FILES;
      const file = async (name: string, from: URL, type: string) =>
        [SWIPL_LANGUAGE_DIR + name, { type, bytes: await readFile(from) }] satisfies [
          string,
          SandboxFile,
        ];
      return Promise.all([
        file(runtime, new URL(runtime, dist), "application/octet-stream"),
        file(runtimeLicense, new URL("vendor/lsp_server/LICENSE", prolog), "text/plain"),
        ...(existsSync(new URL(manual, dist))
          ? [
              file(manual, new URL(manual, dist), "application/octet-stream"),
              file(
                manualLicense,
                new URL("../prolog/vendor/manual/LICENSE.txt", dist),
                "text/plain",
              ),
            ]
          : []),
      ]);
    },
  };
}
