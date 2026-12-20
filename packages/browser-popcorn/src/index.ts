/**
 * Elixir on Popcorn in a host worker of the in-browser runner (the module
 * `build/index.ts` names). The cooked bundle's files are the sandbox's,
 * under `popcorn/`.
 */
import { type BrowserRuntime, sandboxUrl } from "@dp-wasm/browser/sandbox";
import { PopcornRuntime } from "@dp-wasm/runtime-popcorn";

/** Where the cooked bundle's files are, under the sandbox's origin. */
export const POPCORN_DIR = "popcorn/";

const runtime: BrowserRuntime = {
  adapter: (sandbox) =>
    new PopcornRuntime({
      bundleUrl: new URL(sandboxUrl(POPCORN_DIR)),
      importModule: (href) => sandbox.import(href),
      workerBooted: (worker) => {
        sandbox.seal(worker);
      },
    }),
};

export default runtime;
