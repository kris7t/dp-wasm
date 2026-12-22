/**
 * Elixir on Popcorn in a host worker of the in-browser runner (the module
 * `build/index.ts` names). The cooked bundle's files are the sandbox's,
 * under `popcorn/`.
 */
import { type BrowserRuntime, sandboxUrl } from "@dp-wasm/browser/sandbox";
import { bootPopcornLanguage, PopcornRuntime } from "@dp-wasm/runtime-popcorn";

/** Where the cooked bundle's files are, under the sandbox's origin. */
export const POPCORN_DIR = "popcorn/";
/** Where the language bundle's files are, if the sandbox was given them. */
export const POPCORN_LANGUAGE_DIR = "popcorn-language/";

const runtime: BrowserRuntime = {
  adapter: (sandbox) =>
    new PopcornRuntime({
      bundleUrl: new URL(sandboxUrl(POPCORN_DIR)),
      importModule: (href) => sandbox.import(href),
      workerBooted: (worker) => {
        sandbox.seal(worker);
      },
    }),
  language: (sandbox) => {
    const bundleUrl = new URL(sandboxUrl(POPCORN_LANGUAGE_DIR));
    if (!sandbox.files.has(new URL("index.mjs", bundleUrl).href))
      return Promise.reject(new Error("the sandbox has no language bundle for Elixir"));
    return bootPopcornLanguage({
      bundleUrl,
      importModule: (href) => sandbox.import(href),
      workerBooted: (worker) => {
        sandbox.seal(worker);
      },
    });
  },
};

export default runtime;
