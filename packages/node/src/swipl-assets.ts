import { readdir, readFile } from "node:fs/promises";

import type { SwiplWorkerAssets } from "@dp-wasm/runtime-swipl";

const runtime = import.meta.resolve("@dp-wasm/runtime-swipl");
const library = new URL("../prolog/lib/", runtime);
const wasm = new URL("../dist/swipl-web.wasm", runtime);
const data = new URL("swipl-web.data", import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));

let assets: Promise<SwiplWorkerAssets> | undefined;

/** Read the trusted assets in the host, before passing them to a worker. */
export function loadSwiplAssets(): Promise<SwiplWorkerAssets> {
  assets ??= readAssets().catch((error: unknown) => {
    assets = undefined;
    throw error;
  });
  return assets;
}

async function readAssets(): Promise<SwiplWorkerAssets> {
  const [wasmBytes, dataBytes, files] = await Promise.all([
    readFile(wasm),
    readFile(data),
    readdir(library),
  ]);
  return {
    wasm: wasmBytes,
    data: dataBytes,
    library: await Promise.all(
      files
        .filter((file) => file.endsWith(".pl"))
        .map(async (fileName) => ({
          fileName,
          source: await readFile(new URL(fileName, library), "utf8"),
        })),
    ),
  };
}
