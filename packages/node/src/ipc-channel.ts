import type { Readable, Writable } from "node:stream";

import type { Channel } from "@dp-wasm/core";

import { decodeFrame, encodeFrame, FrameTooLargeError, frameReader } from "./frames.ts";

/**
 * The file descriptor on which a host process writes to the coordinator; it
 * reads from stdin. (Not stdout, where stray runtime logging would corrupt
 * the stream; and not a socket on one descriptor, because a host process may
 * not use `node:net` under the permission model of Node 25 and later.)
 */
export const CHANNEL_FD = 3;

/**
 * The limits are required, so that each channel decides how far it trusts
 * the other end: `Infinity` only for a trusted one.
 */
export interface StreamChannelOptions {
  /** Larger incoming messages close the channel unread. */
  maxMessageBytes: number;
  /**
   * Bytes of outgoing messages that may wait behind the oldest one not
   * written out yet: sending more closes the channel, because the other end
   * isn't reading (e.g. so that replies to its requests pile up here).
   * Counted behind the oldest message, so that any one message can be sent.
   */
  maxQueuedBytes: number;
  /**
   * Called before the channel closes because of an oversized or invalid
   * message, or because the other end doesn't read.
   */
  onInvalid?: (reason: string) => void;
}

/**
 * A {@link Channel} over a pair of byte streams (see `frames.ts`). Closing
 * either end, or a host process exiting, closes the channel on both sides.
 */
export function streamChannel(
  input: Readable,
  output: Writable,
  options: StreamChannelOptions,
): Channel {
  // A limit that isn't a number would compare false, and limit nothing.
  for (const name of ["maxMessageBytes", "maxQueuedBytes"] as const) {
    const limit = options[name] as unknown;
    if (!(limit === Infinity || (Number.isSafeInteger(limit) && (limit as number) > 0))) {
      throw new TypeError(`invalid ${name}: ${String(limit)}`);
    }
  }
  let handler: ((message: unknown) => void) | undefined;
  const closeHandlers: (() => void)[] = [];
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    input.destroy();
    output.destroy();
    for (const closeHandler of closeHandlers.splice(0)) closeHandler();
  };
  const invalid = (reason: string) => {
    options.onInvalid?.(reason);
    close();
  };

  const read = frameReader(options.maxMessageBytes, (body) => {
    let message: unknown;
    try {
      message = decodeFrame(body);
    } catch {
      invalid("invalid message");
      return;
    }
    handler?.(message);
  });
  input.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      read(chunk);
    } catch (error) {
      if (!(error instanceof FrameTooLargeError)) throw error;
      invalid(error.message);
    }
  });
  for (const stream of [input, output]) {
    stream.on("close", close);
    stream.on("error", close);
  }
  input.on("end", close);

  const { maxQueuedBytes } = options;
  // Sizes of the messages being written, oldest first, and their sum.
  const queued: number[] = [];
  let queuedBytes = 0;
  const written = () => {
    queuedBytes -= queued.shift() ?? 0;
  };

  return {
    send: (message) => {
      if (closed) throw new Error("channel closed");
      if (queuedBytes - (queued[0] ?? 0) > maxQueuedBytes) {
        invalid("the other end is not reading its messages");
        throw new Error("channel closed");
      }
      const frame = encodeFrame(message);
      queued.push(frame.byteLength);
      queuedBytes += frame.byteLength;
      output.write(frame, written);
    },
    onMessage: (messageHandler) => {
      handler = messageHandler;
    },
    onClose: (closeHandler) => {
      if (closed) closeHandler();
      else closeHandlers.push(closeHandler);
    },
    close,
  };
}
