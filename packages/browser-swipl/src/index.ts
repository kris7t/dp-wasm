/**
 * SWI-Prolog in a host worker of the in-browser runner (the module
 * `build/index.ts` names). Its files are the sandbox's, under `swipl/`, and
 * its VMs' worker is the runtime's entry module `swipl-worker`.
 */
import {
  type BrowserRuntime,
  runtimeEntryUrl,
  type Sandbox,
  sandboxUrl,
} from "@dp-wasm/browser/sandbox";
import type { VmRole } from "@dp-wasm/core";
import { SwiplRuntime, type SwiplWorkerAssets } from "@dp-wasm/runtime-swipl";

/** Where SWI-Prolog's files are, under the sandbox's origin. */
export const SWIPL_DIR = "swipl/";
/** The name of the VMs' worker module. */
export const SWIPL_WORKER = "swipl-worker";
/** The engine, its library image, and the support code for each role. */
export const SWIPL_FILES = Object.freeze({
  wasm: "swipl-web.wasm",
  data: "swipl-web.data",
  grader: "grader.qlf",
  student: "student_bridge.qlf",
});

/** The engine and only the support code each role needs, read once per role. */
function assetLoader(sandbox: Sandbox): (role: VmRole) => Promise<SwiplWorkerAssets> {
  const read = async (name: string) => {
    const blob = sandbox.files.get(sandboxUrl(SWIPL_DIR + name));
    if (blob === undefined) throw new Error(`the sandbox has no ${SWIPL_DIR}${name}`);
    return new Uint8Array(await blob.arrayBuffer());
  };
  const assets = new Map<VmRole, Promise<SwiplWorkerAssets>>();
  return (role) => {
    let loaded = assets.get(role);
    if (loaded === undefined) {
      const runtime = role === "student" ? SWIPL_FILES.student : SWIPL_FILES.grader;
      loaded = Promise.all([read(SWIPL_FILES.wasm), read(SWIPL_FILES.data), read(runtime)]).then(
        ([wasm, data, runtime]) => ({ wasm, data, runtime }),
      );
      assets.set(role, loaded);
    }
    return loaded;
  };
}

const runtime: BrowserRuntime = {
  adapter: (sandbox) =>
    new SwiplRuntime({
      workerUrl: new URL(runtimeEntryUrl(SWIPL_WORKER)),
      loadAssets: assetLoader(sandbox),
      workerBooted: (worker) => {
        sandbox.seal(worker);
      },
    }),
};

export default runtime;
