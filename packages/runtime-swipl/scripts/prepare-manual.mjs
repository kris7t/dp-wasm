/**
 * Compiles the excerpts of the SWI-Prolog manual, which the Dockerfile's stage
 * `swipl-manual` extracts into `prolog/vendor/manual/` (`npm run build:manual`),
 * into `dist/manual.qlf`, for the editor. Without them, it does without the manual.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { cookRuntime } from "../src/qlf.ts";
import { SwiplWasm, verifySwiplEngine } from "../src/wasm.ts";

const extracted = new URL("../prolog/vendor/manual/manual.pl", import.meta.url);
const cooked = new URL("../dist/manual.qlf", import.meta.url);

export async function prepareManual(runtime) {
  let source;
  try {
    source = await readFile(extracted, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await rm(cooked, { force: true });
    return;
  }
  await verifyVersion(runtime, source);
  const manual = [{ fileName: "vendor/manual/manual.pl", source }];
  await writeFile(cooked, await cookRuntime(runtime, initialize, "manual", manual));
}

/** The manual must be of the engine's version: update both together. */
async function verifyVersion(runtime, source) {
  const version = /^version\((\d+)\)\.$/m.exec(source)?.[1];
  const { module } = await runtime.boot(initialize, {
    memoryBytes: 64 * 1024 * 1024,
    stdout: () => undefined,
    stderr: () => undefined,
  });
  if (module.prolog.call(`current_prolog_flag(version, ${String(version)}).`) !== true)
    throw new Error(
      `the manual is of SWI-Prolog ${String(version)}, not of the engine's version: ` +
        "update the image in the Dockerfile's stage swipl-manual, and run npm run build:manual",
    );
}

if (import.meta.main) {
  const engine = await Promise.all([
    readFile(new URL("../dist/swipl-web.wasm", import.meta.url)),
    readFile(new URL("swipl-web.data", import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"))),
  ]);
  await verifySwiplEngine(...engine);
  await prepareManual(await SwiplWasm.compile(...engine));
}
