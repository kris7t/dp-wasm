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

export interface StreamChannelOptions {
  /** Larger incoming messages close the channel unread. Default: no limit. */
  maxMessageBytes?: number;
  /** Called before the channel closes because of an oversized or invalid message. */
  onInvalid?: (reason: string) => void;
}

/**
 * A {@link Channel} over a pair of byte streams (see `frames.ts`). Closing
 * either end, or a host process exiting, closes the channel on both sides.
 */
export function streamChannel(
  input: Readable,
  output: Writable,
  options: StreamChannelOptions = {},
): Channel {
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

  const read = frameReader(options.maxMessageBytes ?? Infinity, (body) => {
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

  return {
    send: (message) => {
      if (closed) throw new Error("channel closed");
      output.write(encodeFrame(message));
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
