import { abortable } from "./deadline.ts";
import type { RuntimeAdapter, Vm, VmOptions, VmProvider } from "./vm.ts";

export interface LocalVmProviderOptions {
  adapters: readonly RuntimeAdapter[];
  /** Booted, unused VMs kept ready per runtime and option set. Defaults to 1. */
  warm?: number;
  /** Reports failures of background (warm) boots. */
  onWarmError?: (error: unknown) => void;
}

interface WarmVm {
  vm: Promise<Vm>;
  alive: boolean;
}

/**
 * Boots VMs in the current realm (in Node: in this process's worker threads).
 * Keeps a few VMs booted ahead of time, so a lease only costs loading code.
 */
export class LocalVmProvider implements VmProvider {
  readonly #adapters: ReadonlyMap<string, RuntimeAdapter>;
  readonly #warmCount: number;
  readonly #onWarmError: (error: unknown) => void;
  readonly #warm = new Map<string, WarmVm[]>();
  #closed = false;

  constructor(options: LocalVmProviderOptions) {
    this.#adapters = new Map(options.adapters.map((adapter) => [adapter.id, adapter]));
    this.#warmCount = options.warm ?? 1;
    this.#onWarmError = options.onWarmError ?? (() => undefined);
  }

  lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm> {
    return abortable(this.#lease(runtime, options), signal, (vm) => {
      vm.dispose();
    });
  }

  async #lease(runtime: string, options: VmOptions): Promise<Vm> {
    if (this.#closed) throw new Error("provider is closed");
    const adapter = this.#adapters.get(runtime);
    if (adapter === undefined) throw new Error(`unknown runtime: ${runtime}`);

    const key = JSON.stringify([
      runtime,
      options.role,
      options.memoryBytes,
      options.outputBytes,
      options.payloadBytes,
    ]);
    const pool = this.#warm.get(key) ?? [];
    this.#warm.set(key, pool);

    let vm: Vm | undefined;
    while (vm === undefined && pool.length > 0) {
      const candidate = pool.shift();
      if (candidate === undefined) break;
      const booted = await candidate.vm.catch(() => undefined);
      if (booted !== undefined && candidate.alive) vm = booted;
      else booted?.dispose();
    }
    vm ??= await adapter.boot(options);
    this.#refill(adapter, options, pool);
    return vm;
  }

  #refill(adapter: RuntimeAdapter, options: VmOptions, pool: WarmVm[]): void {
    while (!this.#closed && pool.length < this.#warmCount) {
      const entry: WarmVm = { vm: adapter.boot(options), alive: true };
      entry.vm.then(
        (vm) => {
          void vm.exited.then(() => {
            entry.alive = false;
          });
        },
        (error: unknown) => {
          entry.alive = false;
          this.#onWarmError(error);
        },
      );
      pool.push(entry);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const pools = [...this.#warm.values()];
    this.#warm.clear();
    await Promise.all(
      pools.flat().map(async (entry) => {
        const vm = await entry.vm.catch(() => undefined);
        vm?.dispose();
      }),
    );
  }
}
