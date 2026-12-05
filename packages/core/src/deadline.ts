/** A point in time after which work is abandoned. */
export class Deadline {
  readonly #end: number;
  readonly #expired: Promise<typeof EXPIRED>;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #hasExpired = false;

  constructor(ms: number, onExpire?: () => void) {
    this.#end = performance.now() + ms;
    this.#expired = new Promise((resolve) => {
      this.#timer = setTimeout(
        () => {
          this.#hasExpired = true;
          onExpire?.();
          resolve(EXPIRED);
        },
        Math.max(0, ms),
      );
    });
  }

  get expired(): boolean {
    return this.#hasExpired;
  }

  /** Milliseconds left, at least 0. */
  remaining(): number {
    return Math.max(0, Math.ceil(this.#end - performance.now()));
  }

  /** Resolves with {@link EXPIRED} when the deadline passes (never, if cancelled first). */
  get promise(): Promise<typeof EXPIRED> {
    return this.#expired;
  }

  cancel(): void {
    clearTimeout(this.#timer);
  }
}

export const EXPIRED: unique symbol = Symbol("expired");

/** Waits for `work`, or for the first of the deadlines to expire. */
export function within<T>(work: Promise<T>, ...deadlines: Deadline[]): Promise<T | typeof EXPIRED> {
  return Promise.race([work, ...deadlines.map((d) => d.promise)]);
}

/** Truncates untrusted text for inclusion in results. */
export function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}\n… (truncated)`;
}
