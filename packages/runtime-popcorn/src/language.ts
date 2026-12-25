import { Checks, type LanguageVm } from "@dp-wasm/core";

import { loadPopcorn } from "./popcorn-api.ts";
import { PopcornVm } from "./vm.ts";

const MiB = 1024 * 1024;

// Not a literal in `new URL`, as for the runtime's bundle.
const BUNDLE_DIR = "../bundle-language/";

/** The cooked language bundle (`npm run build:bundle:language`), which may be missing. */
export const languageBundleUrl = new URL(BUNDLE_DIR, import.meta.url);

export interface PopcornLanguageOptions {
  /** As in `PopcornRuntimeOptions`, for the language bundle. */
  bundleUrl?: URL;
  importModule?: (href: string) => Promise<unknown>;
  workerBooted?: (worker: Worker) => void;
}

/**
 * Boots a VM with ElixirSense, from a bundle of its own (`elixir/lib/language/`),
 * so that graders don't depend on it. Its host stops it by going away.
 */
export async function bootPopcornLanguage(
  options: PopcornLanguageOptions = {},
): Promise<LanguageVm> {
  const { bundleUrl = languageBundleUrl, importModule, workerBooted } = options;
  const Popcorn = await loadPopcorn(bundleUrl, importModule);
  const vm = new PopcornVm(
    Popcorn,
    {
      role: "student",
      memoryBytes: 512 * MiB,
      outputBytes: MiB,
      // Grading's: a language VM gets no calls and compiles no artifacts.
      payloadBytes: 1,
      artifactBytes: 1,
    },
    { booted: workerBooted ?? (() => undefined), stopped: () => Promise.resolve() },
  );
  await vm.booted;
  const checks = new Checks();
  return {
    request: async (request, timeoutMs) => {
      if (request.op !== "check") return vm.language(request, timeoutMs);
      const reply = await checks.run(
        request,
        () => {
          vm.cancelCheck(request.epoch);
        },
        () => vm.language(request, timeoutMs),
      );
      return reply ?? { ok: true, value: { ok: false, error: "The check was cancelled." } };
    },
    keepCheck: (epoch) => {
      checks.keep(epoch);
    },
    cancelChecks: (epoch) => {
      checks.cancel(epoch);
    },
  };
}
