import * as z from "zod";

/**
 * A bidirectional message pipe: a `MessagePort`, or a stream between Node
 * processes. Messages are JSON values, which may contain `Uint8Array`s; an
 * `undefined` property may arrive missing.
 */
export interface Channel {
  send(message: unknown): void;
  /** Registers the (single) message handler. */
  onMessage(handler: (message: unknown) => void): void;
  /** Registers a handler for the channel closing from either side. */
  onClose(handler: () => void): void;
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

/**
 * Request/response and events over a {@link Channel}, in both directions.
 * Incoming messages are validated; parameters and results are validated by
 * the handlers and callers, which know their schemas.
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
  #nextId = 0;
  #closed = false;

  constructor(channel: Channel) {
    this.#channel = channel;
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

  request(method: string, params: unknown): Promise<unknown> {
    if (this.#closed) return Promise.reject(new RpcClosedError("channel closed"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#send({ t: "req", id, method, params });
    });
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

  onClose(handler: () => void): void {
    if (this.#closed) handler();
    else this.#closeHandlers.push(handler);
  }

  close(): void {
    this.#channel.close();
    this.#shutdown();
  }

  #send(message: Message): void {
    try {
      this.#channel.send(message);
    } catch {
      this.#shutdown();
    }
  }

  #receive(raw: unknown): void {
    const parsed = Message.safeParse(raw);
    if (!parsed.success) return; // Ignore garbage; callers time out.
    const message = parsed.data;
    switch (message.t) {
      case "req":
        void this.#serve(message.id, message.method, message.params);
        break;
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

  async #serve(id: number, method: string, params: unknown): Promise<void> {
    const handler = this.#handlers.get(method);
    try {
      if (handler === undefined) throw new Error(`unknown method: ${method}`);
      const result = await handler(params);
      if (!this.#closed) this.#send({ t: "res", id, ok: true, result });
    } catch (error) {
      if (!this.#closed) this.#send({ t: "res", id, ok: false, error: String(error) });
    }
  }

  #shutdown(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const { reject } of this.#pending.values()) reject(new RpcClosedError("channel closed"));
    this.#pending.clear();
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
