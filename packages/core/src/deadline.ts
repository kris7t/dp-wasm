const MAX_DELAY_MS = 2 ** 31 - 1;

/** A point in time after which work is abandoned. */
export class Deadline {
  readonly #end: number;
  readonly #expired: Promise<typeof EXPIRED>;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #hasExpired = false;

  constructor(ms: number, onExpire?: () => void) {
    this.#end = performance.now() + ms;
    this.#expired = new Promise((resolve) => {
      const expire = () => {
        const remaining = this.remaining();
        if (remaining > 0) {
          this.#timer = setTimeout(expire, Math.min(remaining, MAX_DELAY_MS));
          return;
        }
        this.#hasExpired = true;
        onExpire?.();
        resolve(EXPIRED);
      };
      this.#timer = setTimeout(expire, Math.min(this.remaining(), MAX_DELAY_MS));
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

/**
 * Waits for `work` unless `signal` aborts first, in which case it rejects
 * with the signal's reason and passes `work`'s eventual value to `discard`.
 */
export function abortable<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  discard: (value: T) => void = () => undefined,
): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    work.then(discard, () => undefined);
    return Promise.reject(signal.reason as Error);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      work.then(discard, () => undefined);
      reject(signal.reason as Error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) discard(value);
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** A cumulative time budget for sequential operations at the runtime boundary. */
export class ExecutionBudget {
  readonly #limitMs: number;
  #usedMs = 0;
  #started: number | undefined;

  constructor(ms: number) {
    this.#limitMs = ms;
  }

  /** Includes an active request when the VM is stopped mid-call. */
  get elapsedMs(): number {
    return this.#usedMs + (this.#started === undefined ? 0 : performance.now() - this.#started);
  }

  async run<T>(work: () => Promise<T>): Promise<T | typeof EXPIRED> {
    const remaining = this.#limitMs - this.#usedMs;
    if (remaining <= 0) return EXPIRED;
    this.#started = performance.now();
    const deadline = new Deadline(remaining);
    let result;
    try {
      result = await within(work(), deadline);
    } finally {
      deadline.cancel();
      this.#usedMs = this.elapsedMs;
      this.#started = undefined;
    }
    return this.#usedMs >= this.#limitMs ? EXPIRED : result;
  }
}

/** Truncates untrusted text for inclusion in results. */
export function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}\n… (truncated)`;
}
