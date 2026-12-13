/** Elapsed milliseconds and cancellable one-shot timers on the same clock. */
export interface Clock {
  now(): number;
  /** Calls the handler asynchronously. Cancelling even after it fires is harmless. */
  after(ms: number, handler: () => void): () => void;
}

export const systemClock: Clock = Object.freeze({
  now: () => performance.now(),
  after(ms: number, handler: () => void) {
    const timer = setTimeout(handler, ms);
    return () => {
      clearTimeout(timer);
    };
  },
});

const MAX_DELAY_MS = 2 ** 31 - 1;

/** A point in time after which work is abandoned. */
export class Deadline {
  readonly #end: number;
  readonly #expired: Promise<typeof EXPIRED>;
  readonly clock: Clock;
  #cancel: (() => void) | undefined;
  #hasExpired = false;

  constructor(ms: number, onExpire?: () => void, clock: Clock = systemClock) {
    this.clock = clock;
    this.#end = this.clock.now() + ms;
    this.#expired = new Promise((resolve) => {
      const expire = () => {
        const remaining = this.remaining();
        if (remaining > 0) {
          this.#cancel = clock.after(Math.min(remaining, MAX_DELAY_MS), expire);
          return;
        }
        this.#hasExpired = true;
        onExpire?.();
        resolve(EXPIRED);
      };
      this.#cancel = clock.after(Math.min(this.remaining(), MAX_DELAY_MS), expire);
    });
  }

  get expired(): boolean {
    return this.#hasExpired;
  }

  /** Milliseconds left, at least 0. */
  remaining(): number {
    return Math.max(0, Math.ceil(this.#end - this.clock.now()));
  }

  /** Resolves with {@link EXPIRED} when the deadline passes (never, if cancelled first). */
  get promise(): Promise<typeof EXPIRED> {
    return this.#expired;
  }

  cancel(): void {
    this.#cancel?.();
  }
}

export const EXPIRED: unique symbol = Symbol("expired");

/** Waits for `work`, or for the first of the deadlines to expire. */
export function within<T>(work: Promise<T>, ...deadlines: Deadline[]): Promise<T | typeof EXPIRED> {
  return Promise.race([work, ...deadlines.map((d) => d.promise)]);
}

/**
 * Waits for `work` unless `signal` aborts first, in which case it rejects
 * with the signal's reason, and `work` goes on unwatched: only for waits
 * whose result needs no cleanup. (A lease does: see `leaseUnlessAborted`.)
 */
export function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason as Error);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      work.catch(() => undefined);
      reject(signal.reason as Error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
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
  readonly #clock: Clock;
  readonly #limitMs: number;
  #usedMs = 0;
  #started: number | undefined;

  constructor(ms: number, clock: Clock = systemClock) {
    this.#clock = clock;
    this.#limitMs = ms;
  }

  /** Includes an active request when the VM is stopped mid-call. */
  get elapsedMs(): number {
    return this.#usedMs + (this.#started === undefined ? 0 : this.#clock.now() - this.#started);
  }

  async run<T>(work: () => Promise<T>): Promise<T | typeof EXPIRED> {
    const remaining = this.#limitMs - this.#usedMs;
    if (remaining <= 0) return EXPIRED;
    this.#started = this.#clock.now();
    const deadline = new Deadline(remaining, undefined, this.#clock);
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

const TRUNCATED = "\n… (truncated)";

/**
 * Truncates untrusted text for inclusion in results: to at most
 * `maxLength` characters (UTF-16 code units, as `length` counts and
 * schemas check), a mark that it was truncated included, so that it fits
 * wherever that limit is enforced.
 */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength < TRUNCATED.length) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - TRUNCATED.length)}${TRUNCATED}`;
}
