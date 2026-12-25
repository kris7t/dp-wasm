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
import { bootSwiplLanguage, SwiplRuntime, type SwiplWorkerAssets } from "@dp-wasm/runtime-swipl";

/** Where SWI-Prolog's files are, under the sandbox's origin. */
export const SWIPL_DIR = "swipl/";
/** Where the editor's files are, if the sandbox was given them. */
export const SWIPL_LANGUAGE_DIR = "swipl-language/";
/** The name of the VMs' worker module. */
export const SWIPL_WORKER = "swipl-worker";
/** The engine, its library image, and the support code for each role. */
export const SWIPL_FILES = Object.freeze({
  wasm: "swipl-web.wasm",
  data: "swipl-web.data",
  grader: "grader.qlf",
  student: "student_bridge.qlf",
});

/**
 * The editor's language support, and the manual, if it was built; both have
 * others' work, with its license.
 */
export const SWIPL_LANGUAGE_FILES = Object.freeze({
  runtime: "language.qlf",
  manual: "manual.qlf",
  runtimeLicense: "lsp_server.LICENSE.txt",
  manualLicense: "manual.LICENSE.txt",
});

async function read(sandbox: Sandbox, path: string): Promise<Uint8Array> {
  const blob = sandbox.files.get(sandboxUrl(path));
  if (blob === undefined) throw new Error(`the sandbox has no ${path}`);
  return new Uint8Array(await blob.arrayBuffer());
}

/** The engine and only the support code each role needs, read once per role. */
function assetLoader(sandbox: Sandbox): (role: VmRole) => Promise<SwiplWorkerAssets> {
  const assets = new Map<VmRole, Promise<SwiplWorkerAssets>>();
  return (role) => {
    let loaded = assets.get(role);
    if (loaded === undefined) {
      const runtime = role === "student" ? SWIPL_FILES.student : SWIPL_FILES.grader;
      loaded = Promise.all([
        read(sandbox, SWIPL_DIR + SWIPL_FILES.wasm),
        read(sandbox, SWIPL_DIR + SWIPL_FILES.data),
        read(sandbox, SWIPL_DIR + runtime),
      ]).then(([wasm, data, runtime]) => ({ wasm, data, runtime }));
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
  language: async (sandbox) => {
    const manualPath = SWIPL_LANGUAGE_DIR + SWIPL_LANGUAGE_FILES.manual;
    const hasManual = sandbox.files.has(sandboxUrl(manualPath));
    const [wasm, data, runtime, manual] = await Promise.all([
      read(sandbox, SWIPL_DIR + SWIPL_FILES.wasm),
      read(sandbox, SWIPL_DIR + SWIPL_FILES.data),
      read(sandbox, SWIPL_LANGUAGE_DIR + SWIPL_LANGUAGE_FILES.runtime),
      hasManual ? read(sandbox, manualPath) : null,
    ]);
    return bootSwiplLanguage({
      workerUrl: new URL(runtimeEntryUrl(SWIPL_WORKER)),
      assets: { wasm, data, runtime, language: { manual } },
      workerBooted: (worker) => {
        sandbox.seal(worker);
      },
    });
  },
};

export default runtime;
