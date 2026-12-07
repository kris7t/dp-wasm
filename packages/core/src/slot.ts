/**
 * Room for one thing at a time: a VM in a host process sized for one, or a
 * host process of a role whose VMs each have one.
 */
import { abortable } from "./deadline.ts";

/** Frees a held {@link Slot} once `gone` settles: what holds it is gone by then. */
export type FreeSlot = (gone: Promise<unknown>) => void;

/**
 * A slot that one holder has at a time, in the order they asked for it.
 * A holder frees it once what it put there is gone, e.g. a VM torn down,
 * which may be long after the holder is done with it.
 */
export class Slot {
  /** Settles once everyone who asked so far has freed the slot. */
  #free: Promise<void> = Promise.resolve();

  /**
   * Waits for the slot and takes it: call the result exactly once, with
   * what settles once the holder's thing is gone. Rejects, without taking
   * the slot, if `signal` aborts while waiting.
   */
  async take(signal?: AbortSignal): Promise<FreeSlot> {
    const previous = this.#free;
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.#free = promise;
    const free: FreeSlot = (gone) => {
      const freed = () => {
        resolve(undefined);
      };
      void gone.then(freed, freed);
    };
    try {
      await abortable(previous, signal);
    } catch (error) {
      // Passed on to the next in line once the previous holder frees it.
      free(previous);
      throw error;
    }
    return free;
  }

  /** Settles once everyone who asked for the slot so far has freed it. */
  drained(): Promise<void> {
    return this.#free;
  }
}
