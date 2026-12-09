/**
 * Run-to-completion messaging between the lifecycle's cores (see
 * docs/formal-verification.md, "Refactoring the lifecycle").
 *
 * A core is a state machine: it {@link Core.receive}s one message at a
 * time, updates its state, and acts only through its outputs, which send
 * messages to other cores or ask its shell for I/O; nothing it does awaits.
 * The cores of a process share one {@link Mailbox}, which processes their
 * messages one at a time, in the order they were posted. An outside event
 * (a channel message, a timer, a process exit, a call from the job's code)
 * is processed with every message it causes before the next outside event:
 * the models' atomic step.
 */

/** A state machine that processes messages of type `M` one at a time. */
export interface Core<M> {
  /** Processes `message` to completion: it may post messages, but never awaits. */
  receive(message: M): void;
}

/** Where messages for a core are posted. */
export type Address<M> = (message: M) => void;

/**
 * The FIFO queue of a process's cores. Posting while idle processes the
 * message at once, and every message posted meanwhile, before returning;
 * posting while processing queues the message after those already queued.
 */
export class Mailbox {
  readonly #queue: (() => void)[] = [];
  #processing = false;

  /** The address of `core` in this mailbox. */
  addressOf<M>(core: Core<M>): Address<M> {
    return (message) => {
      this.post(() => {
        core.receive(message);
      });
    };
  }

  /**
   * Queues `deliver`, and processes the queue unless it is being processed
   * already. A delivery that throws is a bug in a core: the queue is still
   * processed to the end, and then the first error is thrown.
   */
  post(deliver: () => void): void {
    this.#queue.push(deliver);
    if (this.#processing) return;
    this.#processing = true;
    let failure: { error: unknown } | undefined;
    try {
      for (let next = this.#queue.shift(); next !== undefined; next = this.#queue.shift()) {
        try {
          next();
        } catch (error) {
          failure ??= { error };
        }
      }
    } finally {
      this.#processing = false;
    }
    if (failure !== undefined) throw failure.error;
  }

  /** Whether a message is being processed. */
  get processing(): boolean {
    return this.#processing;
  }
}
