import type { LanguageVm } from "@dp-wasm/core";

import { SwiplVm } from "./adapter.ts";
import type { SwiplWorkerAssets } from "./worker-protocol.ts";

const MiB = 1024 * 1024;

export interface SwiplLanguageOptions {
  /** As in `SwiplRuntimeOptions`. */
  workerUrl: URL;
  workerBooted?: (worker: Worker) => void;
  /** The engine, `language.qlf` and `manual.qlf`, which may be missing. */
  assets: Required<SwiplWorkerAssets>;
}

/**
 * Boots a VM with the language support (`prolog/lib/language.pl`) and the
 * manual, which graders don't depend on. Its host stops it by going away.
 */
export async function bootSwiplLanguage(options: SwiplLanguageOptions): Promise<LanguageVm> {
  const { assets, ...hooks } = options;
  const vm = new SwiplVm(
    hooks,
    {
      role: "student",
      memoryBytes: 256 * MiB,
      outputBytes: MiB,
      // Grading's: a language VM gets no calls and compiles no artifacts.
      payloadBytes: 1,
      artifactBytes: 1,
    },
    assets,
  );
  await vm.boot();
  return { request: (request, timeoutMs) => vm.language(request, timeoutMs) };
}
