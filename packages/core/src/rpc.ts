import * as z from "zod";

import { MAX_TEXT } from "./bounds.ts";
import { truncate } from "./deadline.ts";
import { messageBytes } from "./message-bytes.ts";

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
   * it sent an invalid message, a reply to no request of this peer's or an
   * event it doesn't handle, requested a method it doesn't handle, or too
   * many at once.
   */
  onViolation?: (reason: string) => void;
}

/**
 * Request/response and events over a {@link Channel}, in both directions.
 * Incoming messages are validated; parameters and results are validated by
 * the handlers and callers, which know their schemas. Anything a
 * well-behaved other end doesn't send closes the peer: an invalid message, a
 * reply to no request of this peer's, an event without a handler, a request
 * for a method without one, or over `maxIncomingRequests`. So the other end
 * has nothing to send but replies it owes and requests it may make: it can't
 * make this peer queue replies without bound, nor flood it with messages
 * that a channel without backpressure (a `MessagePort`) would queue.
 */
export class RpcPeer {
  readonly #channel: Channel;
  readonly #handlers = new Map<string, Handler>();
  readonly #eventHandlers = new Map<string, (params: unknown) => void>();
  readonly #pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  /** Requests aborted before their reply came, which may still come. */
  readonly #abandoned = new Set<number>();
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
        if (!this.#pending.delete(id)) return;
        this.#abandoned.add(id);
        reject(signal.reason);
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
    if (this.#closed) return;
    const parsed = Message.safeParse(raw);
    if (!parsed.success) {
      this.#violate("an invalid message");
      return;
    }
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
        if (pending === undefined) {
          if (!this.#abandoned.delete(message.id)) this.#violate("a reply to no request");
          break;
        }
        this.#pending.delete(message.id);
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new Error(message.error));
        break;
      }
      case "evt": {
        const handler = this.#eventHandlers.get(message.name);
        if (handler === undefined) this.#violate("an unknown event");
        else handler(message.params);
        break;
      }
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
    this.#abandoned.clear();
  }

  /** The channel is closed. */
  #shutdown(): void {
    this.#stop();
    if (this.#ended) return;
    this.#ended = true;
    for (const handler of this.#closeHandlers.splice(0)) handler();
  }
}

export interface MessagePortChannelOptions {
  /**
   * Larger incoming messages, measured as they would be in JSON (see
   * {@link messageBytes}), close the channel, and so do messages that aren't
   * JSON values with `Uint8Array`s or that transfer ports. A `MessagePort`
   * delivers each message before anyone can see it, so this bounds only what
   * this end keeps and goes on to read. Unbounded by default.
   */
  maxMessageBytes?: number;
  /**
   * Bytes of outgoing messages that may wait unacknowledged behind the
   * oldest one: sending more closes the channel, because the other end isn't
   * reading (e.g. so that replies to its requests pile up). The other end's
   * channel acknowledges each message once it has handed it on, so this
   * only holds as long as its code is the channel's. Unbounded by default.
   */
  maxQueuedBytes?: number;
  /**
   * Called before the channel closes because of an invalid or oversized
   * message, or because the other end doesn't read.
   */
  onInvalid?: (reason: string) => void;
}

/** What a {@link messagePortChannel} sends: a message, or how many it has handed on. */
const PortMessage = z.union([
  z.strictObject({ m: z.unknown() }),
  z.strictObject({ ack: z.int().nonnegative() }),
]);

/** How long a channel waits to acknowledge messages together. */
const ACK_DELAY_MS = 0;

/**
 * A {@link Channel} over a `MessagePort` whose other end is one too. Each
 * end acknowledges the messages it handed on, so that the other can bound
 * what waits for it (see {@link MessagePortChannelOptions}).
 */
export function messagePortChannel(
  port: MessagePort,
  options: MessagePortChannelOptions = {},
): Channel {
  const { maxMessageBytes = Infinity, maxQueuedBytes = Infinity, onInvalid } = options;
  const closeHandlers: (() => void)[] = [];
  let closed = false;
  const fireClose = () => {
    if (closed) return;
    closed = true;
    port.close();
    for (const handler of closeHandlers) handler();
  };
  const invalid = (reason: string) => {
    if (closed) return;
    onInvalid?.(reason);
    fireClose();
  };
  // `close` events on ports are not universally supported; closing locally
  // notifies only this side.
  port.addEventListener("close", fireClose);
  port.addEventListener("messageerror", () => {
    invalid("an unreadable message");
  });

  // Sizes of the messages sent and not acknowledged yet, oldest first, and their sum.
  const queued: number[] = [];
  let queuedBytes = 0;
  let acknowledged = 0;
  let sent = 0;
  const acknowledge = (count: number) => {
    if (count < acknowledged || count > sent) {
      invalid("an acknowledgement of messages it wasn't sent");
      return;
    }
    for (; acknowledged < count; acknowledged++) queuedBytes -= queued.shift() ?? 0;
  };

  let received = 0;
  let acking = false;
  const ack = () => {
    acking = false;
    if (!closed) port.postMessage({ ack: received });
  };

  return {
    send: (message) => {
      if (closed) throw new Error("channel closed");
      if (maxQueuedBytes !== Infinity) {
        const bytes = messageBytes(message, Infinity);
        const oldest = queued[0];
        if (oldest !== undefined && queuedBytes - oldest + bytes > maxQueuedBytes) {
          invalid("the other end is not reading its messages");
          throw new Error("channel closed");
        }
        queued.push(bytes);
        queuedBytes += bytes;
      }
      sent++;
      port.postMessage({ m: message });
    },
    onMessage: (handler) => {
      port.addEventListener("message", (event) => {
        if (closed) return;
        const parsed = PortMessage.safeParse(event.data);
        if (!parsed.success) {
          invalid("an invalid message");
          return;
        }
        if ("ack" in parsed.data) {
          if (maxQueuedBytes !== Infinity) acknowledge(parsed.data.ack);
          return;
        }
        const { m: message } = parsed.data;
        if (
          maxMessageBytes !== Infinity &&
          (event.ports.length > 0 || messageBytes(message, maxMessageBytes) > maxMessageBytes)
        ) {
          invalid(`a message over ${String(maxMessageBytes)} bytes, or of other than JSON values`);
          return;
        }
        received++;
        handler(message);
        // Together with the others handed on before it goes out.
        if (!acking) {
          acking = true;
          setTimeout(ack, ACK_DELAY_MS);
        }
      });
      port.start();
    },
    onClose: (handler) => closeHandlers.push(handler),
    close: fireClose,
  };
}
