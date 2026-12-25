interface Check {
  kept: boolean;
  readonly cancel: () => void;
}

/**
 * Which of a language VM's checks to cancel (see `LanguageVm`), for runtimes
 * to use. Cancelling one is up to the runtime.
 */
export class Checks {
  readonly #running = new Map<number, Check>();
  /** Checks up to this epoch are cancelled, but for those kept. */
  #cancelled = 0;

  /**
   * Runs a check, which `cancel` ends early. Cancels those of lower epochs.
   * `undefined` if the check itself is cancelled already.
   */
  async run<T>(
    { epoch, keep = false }: { epoch: number; keep?: boolean | undefined },
    cancel: () => void,
    check: () => Promise<T>,
  ): Promise<T | undefined> {
    if (!keep && epoch <= this.#cancelled) return undefined;
    this.cancel(epoch - 1);
    this.#running.set(epoch, { kept: keep, cancel });
    try {
      return await check();
    } finally {
      this.#running.delete(epoch);
    }
  }

  /** Has the running check of `epoch` go on to its end, whatever is cancelled. */
  keep(epoch: number): void {
    const check = this.#running.get(epoch);
    if (check !== undefined) check.kept = true;
  }

  /** Cancels the checks up to `epoch`, but for those kept. */
  cancel(epoch: number): void {
    this.#cancelled = Math.max(this.#cancelled, epoch);
    for (const [other, { kept, cancel }] of this.#running) if (other <= epoch && !kept) cancel();
  }
}
