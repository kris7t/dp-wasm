import { abortable } from "./deadline.ts";
import type { RuntimeAdapter, Vm, VmOptions, VmProvider } from "./vm.ts";

export interface LocalVmProviderOptions {
  adapters: readonly RuntimeAdapter[];
}

/**
 * Boots VMs in the current realm (in Node: in this process's worker threads),
 * each when it is leased. Nothing boots ahead: a VM booting next to a running
 * one would take CPU from it, and from the student code it runs.
 */
export class LocalVmProvider implements VmProvider {
  readonly #adapters: ReadonlyMap<string, RuntimeAdapter>;
  #closed = false;

  constructor(options: LocalVmProviderOptions) {
    this.#adapters = new Map(options.adapters.map((adapter) => [adapter.id, adapter]));
  }

  lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    return abortable(this.#boot(runtime, options), signal, (vm) => {
      vm.dispose();
    });
  }

  async #boot(runtime: string, options: VmOptions): Promise<Vm> {
    if (this.#closed) throw new Error("provider is closed");
    const adapter = this.#adapters.get(runtime);
    if (adapter === undefined) throw new Error(`unknown runtime: ${runtime}`);
    return adapter.boot(options);
  }

  close(): Promise<void> {
    this.#closed = true;
    return Promise.resolve();
  }
}
