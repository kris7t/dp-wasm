import * as z from "zod";

import { MAX_TEXT } from "./bounds.ts";
import { truncate } from "./deadline.ts";

/**
 * A bidirectional message pipe: a `MessagePort`, or a stream between Node
 * processes. Messages are JSON values, which may contain `Uint8Array`s; an
 * `undefined` property may arrive missing.
 */
export interface Channel {
  send(message: unknown): void;
  /** Registers the (single) message handler. */
  onMessage(handler: (message: unknown) => void): void;
  /**
   * Registers a handler for the channel closing from either side: once it
   * is closed, also what was sent before delivered, as far as it goes.
   */
  onClose(handler: () => void): void;
  /**
   * Closes the channel: nothing more is sent or received, but what was sent
   * before is still delivered (unless the transport fails), and then the
   * channel is closed.
   */
  close(): void;
}

const Message = z.union([
  z.strictObject({ t: z.literal("req"), id: z.int(), method: z.string(), params: z.unknown() }),
  z.strictObject({ t: z.literal("res"), id: z.int(), ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ t: z.literal("res"), id: z.int(), ok: z.literal(false), error: z.string() }),
  z.strictObject({ t: z.literal("evt"), name: z.string(), params: z.unknown() }),
]);
type Message = z.infer<typeof Message>;

export class RpcClosedError extends Error {
  override name = "RpcClosedError";
}

type Handler = (params: unknown) => unknown;

export interface RpcPeerOptions {
  /**
   * Requests from the other end served at once; one more breaks the
   * protocol. Required, so that each peer decides how far it trusts the
   * other end: `Infinity` only for a trusted one.
   */
  maxIncomingRequests: number;
  /**
   * Called before the peer closes because the other end broke the protocol:
   * it requested a method this peer doesn't handle, or too many at once.
   */
  onViolation?: (reason: string) => void;
}

/**
 * Request/response and events over a {@link Channel}, in both directions.
 * Incoming messages are validated; parameters and results are validated by
 * the handlers and callers, which know their schemas. A request for a method
 * without a handler, or over `maxIncomingRequests`, closes the peer: neither
 * comes from a well-behaved other end, and answering each would let it make
 * this peer queue replies without bound.
 */
export class RpcPeer {
  readonly #channel: Channel;
  readonly #handlers = new Map<string, Handler>();
  readonly #eventHandlers = new Map<string, (params: unknown) => void>();
  readonly #pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  readonly #closeHandlers: (() => void)[] = [];
  readonly #maxIncomingRequests: number;
  readonly #onViolation: ((reason: string) => void) | undefined;
  #incomingRequests = 0;
  #nextId = 0;
  /** Whether nothing more is sent or served. */
  #closed = false;
  /** Whether the channel is closed, and the close handlers ran. */
  #ended = false;

  constructor(channel: Channel, options: RpcPeerOptions) {
    this.#channel = channel;
    this.#maxIncomingRequests = options.maxIncomingRequests;
    this.#onViolation = options.onViolation;
    channel.onMessage((message) => {
      this.#receive(message);
    });
    channel.onClose(() => {
      this.#shutdown();
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Aborting drops the pending reply here. Work already sent may still run. */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed) return Promise.reject(new RpcClosedError("channel closed"));
    if (signal?.aborted) return Promise.reject(signal.reason as Error);
    const id = this.#nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.#pending.set(id, { resolve, reject });
    if (signal !== undefined) {
      const abort = () => {
        if (this.#pending.delete(id)) reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      const unsubscribe = () => {
        signal.removeEventListener("abort", abort);
      };
      void promise.then(unsubscribe, unsubscribe);
    }
    this.#send({ t: "req", id, method, params });
    return promise;
  }

  emit(name: string, params: unknown): void {
    if (!this.#closed) this.#send({ t: "evt", name, params });
  }

  handle(method: string, handler: Handler): void {
    this.#handlers.set(method, handler);
  }

  onEvent(name: string, handler: (params: unknown) => void): void {
    this.#eventHandlers.set(name, handler);
  }

  /** Runs `handler` once the channel is closed (see `Channel.onClose`). */
  onClose(handler: () => void): void {
    if (this.#ended) handler();
    else this.#closeHandlers.push(handler);
  }

  /**
   * Closes the channel: requests still waiting for a reply fail at once,
   * nothing more is sent, but what was sent is still delivered; the close
   * handlers run once the channel is closed.
   */
  close(): void {
    this.#stop();
    this.#channel.close();
  }

  #send(message: Message): void {
    try {
      this.#channel.send(message);
    } catch {
      this.close();
    }
  }

  #receive(raw: unknown): void {
    const parsed = Message.safeParse(raw);
    if (!parsed.success) return; // Ignore garbage; callers time out.
    const message = parsed.data;
    switch (message.t) {
      case "req": {
        const handler = this.#handlers.get(message.method);
        if (handler === undefined) {
          this.#violate("request for an unknown method");
        } else if (this.#incomingRequests >= this.#maxIncomingRequests) {
          this.#violate(`more than ${String(this.#maxIncomingRequests)} requests at once`);
        } else {
          void this.#serve(message.id, handler, message.params);
        }
        break;
      }
      case "res": {
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.ok) pending?.resolve(message.result);
        else pending?.reject(new Error(message.error));
        break;
      }
      case "evt":
        this.#eventHandlers.get(message.name)?.(message.params);
        break;
    }
  }

  async #serve(id: number, handler: Handler, params: unknown): Promise<void> {
    this.#incomingRequests++;
    try {
      const result = await handler(params);
      if (!this.#closed) this.#send({ t: "res", id, ok: true, result });
    } catch (error) {
      // An error may quote the request, e.g. a validation error.
      const text = truncate(String(error), MAX_TEXT);
      if (!this.#closed) this.#send({ t: "res", id, ok: false, error: text });
    } finally {
      this.#incomingRequests--;
    }
  }

  #violate(reason: string): void {
    if (this.#closed) return;
    this.#onViolation?.(reason);
    this.close();
  }

  /** Sends and serves nothing more. */
  #stop(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const { reject } of this.#pending.values()) reject(new RpcClosedError("channel closed"));
    this.#pending.clear();
  }

  /** The channel is closed. */
  #shutdown(): void {
    this.#stop();
    if (this.#ended) return;
    this.#ended = true;
    for (const handler of this.#closeHandlers.splice(0)) handler();
  }
}

/** A {@link Channel} over a `MessagePort` (browsers, workers, and tests). */
export function messagePortChannel(port: MessagePort): Channel {
  const closeHandlers: (() => void)[] = [];
  let closed = false;
  const fireClose = () => {
    if (closed) return;
    closed = true;
    for (const handler of closeHandlers) handler();
  };
  // `close` events on ports are not universally supported; closing locally
  // notifies only this side.
  port.addEventListener("close", fireClose);
  return {
    send: (message) => {
      port.postMessage(message);
    },
    onMessage: (handler) => {
      port.addEventListener("message", (event) => {
        handler(event.data);
      });
      port.start();
    },
    onClose: (handler) => closeHandlers.push(handler),
    close: () => {
      port.close();
      fireClose();
    },
  };
}
