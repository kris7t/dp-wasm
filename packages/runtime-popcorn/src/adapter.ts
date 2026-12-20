import {
  memoryProblem,
  type RuntimeAdapter,
  type RuntimeInfo,
  type Vm,
  type VmOptions,
  type VmOwner,
} from "@dp-wasm/core";

import { loadPopcorn } from "./popcorn-api.ts";
import { PopcornVm, RUNTIME_ID, type WorkerHooks } from "./vm.ts";

export { RUNTIME_ID };

const MiB = 1024 * 1024;

/** Popcorn takes a VM's maximum memory in whole MiB, from 64 MiB to 2 GiB. */
export const POPCORN_RUNTIME: RuntimeInfo = Object.freeze({
  id: RUNTIME_ID,
  memoryBytes: Object.freeze({ min: 64 * MiB, max: 2048 * MiB, step: MiB }),
});

// Not a literal in `new URL`: bundlers would copy the bundle's entry as an
// asset, but whoever bundles this gives the bundle to the runtime themselves.
const BUNDLE_DIR = "../bundle/";

/** The cooked bundle shipped with this package (`npm run build:bundle`). */
export const defaultBundleUrl = new URL(BUNDLE_DIR, import.meta.url);

export interface PopcornRuntimeOptions {
  /** Directory of the cooked Popcorn bundle (`index.mjs`, `otp/`, ...); must end with `/`. */
  bundleUrl?: URL;
  /**
   * Imports a module of the bundle (its `index.mjs`); by default `import()`.
   * The browser's sandboxes, which may not make requests, import from the
   * files they were given instead.
   */
  importModule?: (href: string) => Promise<unknown>;
  /**
   * Resolves once a terminated worker has stopped, with the workers it
   * started (Emscripten's pthreads) and the memory they held: a VM reports
   * its exit only then (see `Vm.exited`), or, if this rejects, that its
   * teardown failed. Browsers can't tell when that is; without it, a VM
   * reports its exit as soon as its worker is terminated.
   */
  workerStopped?: (worker: Worker) => Promise<void>;
  /**
   * Called once a VM has booted, before it runs anything but the runtime's
   * own code (such as compiling a submission). Popcorn starts all of its
   * threads while booting, so a host can refuse the worker any more from
   * then on.
   */
  workerBooted?: (worker: Worker) => void;
}

/**
 * Elixir on Popcorn. Each VM is a full BEAM in its own worker threads; the
 * Elixir side is the `dp_popcorn` application (`elixir/` in this package).
 */
export class PopcornRuntime implements RuntimeAdapter {
  readonly id = RUNTIME_ID;
  readonly #bundleUrl: URL;
  readonly #importModule: ((href: string) => Promise<unknown>) | undefined;
  readonly #workers: WorkerHooks;

  constructor(options: PopcornRuntimeOptions = {}) {
    this.#bundleUrl = options.bundleUrl ?? defaultBundleUrl;
    this.#importModule = options.importModule;
    this.#workers = {
      booted: options.workerBooted ?? (() => undefined),
      stopped: options.workerStopped ?? (() => Promise.resolve()),
    };
  }

  /** Rejects memory Popcorn can't enforce exactly, which the assignment should have refused. */
  async boot(options: VmOptions, owner: VmOwner): Promise<Vm> {
    const problem = memoryProblem(POPCORN_RUNTIME, options.memoryBytes);
    if (problem !== undefined) throw new Error(`invalid VM memory: ${problem}`);
    const Popcorn = await loadPopcorn(this.#bundleUrl, this.#importModule);
    owner.signal.throwIfAborted();
    const vm = new PopcornVm(Popcorn, options, this.#workers);
    // Its worker runs from here: the owner's from here, or still this
    // one's to dispose of if the owner doesn't take it.
    let adopted: Vm;
    try {
      adopted = owner.adopt(vm);
    } catch (error) {
      // Its boot fails as it stops: of no one's concern any more.
      vm.booted.catch(() => undefined);
      vm.dispose();
      throw error;
    }
    await vm.booted;
    return adopted;
  }
}
