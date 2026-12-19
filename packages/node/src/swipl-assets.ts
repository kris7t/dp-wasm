import { readFile } from "node:fs/promises";

import type { VmRole } from "@dp-wasm/core";
import type { SwiplWorkerAssets } from "@dp-wasm/runtime-swipl";

const dist = new URL("../dist/", import.meta.resolve("@dp-wasm/runtime-swipl"));
const data = new URL("swipl-web.data", import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));

const assets = new Map<VmRole, Promise<SwiplWorkerAssets>>();

/** Read the engine and only the support code needed by this host's role. */
export function loadSwiplAssets(role: VmRole): Promise<SwiplWorkerAssets> {
  const cached = assets.get(role);
  if (cached) return cached;
  const entry = role === "student" ? "student_bridge.qlf" : "grader.qlf";
  const loaded = Promise.all([
    readFile(new URL("swipl-web.wasm", dist)),
    readFile(data),
    readFile(new URL(entry, dist)),
  ])
    .then(([wasm, data, runtime]) => ({ wasm, data, runtime }))
    .catch((error: unknown) => {
      assets.delete(role);
      throw error;
    });
  assets.set(role, loaded);
  return loaded;
}
