import { Checks, type LanguageVm } from "@dp-wasm/core";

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
 * Boots a VM with the language support (`prolog/lib/language/language.pl`) and the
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
  const checks = new Checks();
  return {
    request: async (request, timeoutMs) => {
      if (request.op !== "check") return vm.language(request, timeoutMs);
      const cancelled = sharedFlag();
      const reply = await checks.run(
        request,
        () => cancelled && Atomics.store(cancelled, 0, 1),
        () => vm.language(request, timeoutMs, cancelled),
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

/** Missing if the page isn't cross-origin isolated: checks that have started go on, then. */
function sharedFlag(): Int32Array | undefined {
  if (typeof SharedArrayBuffer === "undefined") return undefined;
  return new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
}
