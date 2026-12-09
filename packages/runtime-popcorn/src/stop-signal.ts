import type { VmExit } from "@dp-wasm/core";

/**
 * Whether, and how, a VM has stopped, and the operations that end when it
 * does: as soon as it stops, before its worker has.
 */
export class StopSignal {
  #exit: VmExit | undefined;
  readonly #listeners = new Set<(exit: VmExit) => void>();

  /** How the VM stopped, once it has. */
  get exit(): VmExit | undefined {
    return this.#exit;
  }

  /** Records how the VM stopped, unless it already had; returns whether this stopped it. */
  stop(exit: VmExit): boolean {
    if (this.#exit !== undefined) return false;
    this.#exit = exit;
    for (const listener of this.#listeners) listener(exit);
    this.#listeners.clear();
    return true;
  }

  /**
   * Settles as `operation` does, or with what `stopped` makes of how the VM
   * stopped, as soon as it stops: operations end then, also where Popcorn
   * would leave them pending (it forgets a call before it reads the reply,
   * so a reply it fails on ends nothing). It listens for the stop only while
   * `operation` is pending.
   */
  until<T>(operation: Promise<T>, stopped: (exit: VmExit) => T): Promise<T> {
    const exit = this.#exit;
    if (exit !== undefined) {
      operation.catch(() => undefined);
      return Promise.resolve(stopped(exit));
    }
    return new Promise<T>((resolve, reject) => {
      const listener = (exit: VmExit) => {
        resolve(stopped(exit));
      };
      this.#listeners.add(listener);
      // Settling later than a stop changes nothing, and is observed.
      void operation.then(resolve, reject).finally(() => this.#listeners.delete(listener));
    });
  }
}
