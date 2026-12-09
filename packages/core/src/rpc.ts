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

/** A message of the protocol, as sent on a {@link Channel}. */
export const RpcMessage = z.union([
  z.strictObject({ t: z.literal("req"), id: z.int(), method: z.string(), params: z.unknown() }),
  z.strictObject({ t: z.literal("res"), id: z.int(), ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ t: z.literal("res"), id: z.int(), ok: z.literal(false), error: z.string() }),
  z.strictObject({ t: z.literal("evt"), name: z.string(), params: z.unknown() }),
]);
export type RpcMessage = z.infer<typeof RpcMessage>;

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
