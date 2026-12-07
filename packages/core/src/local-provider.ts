import type { RuntimeAdapter, Vm, VmOptions, VmOwner, VmProvider } from "./vm.ts";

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

  async lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    if (this.#closed) throw new Error("provider is closed");
    const adapter = this.#adapters.get(runtime);
    if (adapter === undefined) throw new Error(`unknown runtime: ${runtime}`);
    // Settles only once the adapter is done: until then it may still adopt
    // a VM. (Its owner disposes of it if the lease was given up, which
    // stops its boot; whoever waits for the lease needn't.)
    return adapter.boot(options, owner);
  }

  close(): Promise<void> {
    this.#closed = true;
    return Promise.resolve();
  }
}
