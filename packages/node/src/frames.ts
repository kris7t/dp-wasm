/**
 * Messages between the coordinator and host processes: each a 4-byte
 * big-endian length followed by that many bytes of UTF-8 JSON, with byte
 * arrays as `{"$bytes": base64}`.
 *
 * Unlike Node's built-in IPC, the reader learns a message's size before
 * buffering it, so the coordinator can refuse oversized messages from a
 * (possibly compromised) host process without allocating them. JSON rather
 * than V8 serialization, which can describe huge sparse arrays in a few bytes.
 */

import { isUtf8 } from "node:buffer";

const HEADER_BYTES = 4;
const MAX_FRAME_BYTES = 2 ** 32 - 1;

export class FrameTooLargeError extends Error {
  override name = "FrameTooLargeError";
  readonly bytes: number;

  constructor(bytes: number, limit: number) {
    super(`message of ${String(bytes)} bytes exceeds the limit of ${String(limit)} bytes`);
    this.bytes = bytes;
  }
}

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message, replaceBytes), "utf8");
  if (body.byteLength > MAX_FRAME_BYTES)
    throw new FrameTooLargeError(body.byteLength, MAX_FRAME_BYTES);
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(body.byteLength);
  return Buffer.concat([header, body]);
}

/** Refuse malformed encodings instead of silently repairing the message. */
export function decodeFrame(body: Buffer): unknown {
  if (!isUtf8(body)) throw new SyntaxError("invalid UTF-8");
  return JSON.parse(body.toString("utf8"), reviveBytes);
}

/**
 * Splits a byte stream into frame bodies. The returned function takes the
 * next chunk and throws {@link FrameTooLargeError} as soon as a header
 * announces more than `maxBytes`; the stream is then unusable. Returning
 * false stops the reader if a handler closes the channel inside a chunk.
 */
export function frameReader(
  maxBytes: number,
  onFrame: (body: Buffer) => boolean,
): (chunk: Buffer) => void {
  let chunks: Buffer[] = [];
  let buffered = 0;
  let expected: number | null = null;

  const take = (bytes: number): Buffer => {
    const all = chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
    const taken = all.subarray(0, bytes);
    const rest = all.subarray(bytes);
    chunks = rest.byteLength === 0 ? [] : [rest];
    buffered = rest.byteLength;
    return taken;
  };

  return (chunk) => {
    chunks.push(chunk);
    buffered += chunk.byteLength;
    for (;;) {
      if (expected === null) {
        if (buffered < HEADER_BYTES) return;
        expected = take(HEADER_BYTES).readUInt32BE(0);
        if (expected > maxBytes) throw new FrameTooLargeError(expected, maxBytes);
      }
      if (buffered < expected) return;
      // Copied so that a retained message doesn't pin the rest of the chunk.
      const body = Buffer.from(take(expected));
      expected = null;
      if (!onFrame(body)) return;
    }
  };
}

function replaceBytes(this: unknown, key: string, value: unknown): unknown {
  // `value` went through `toJSON` already (a `Buffer` would become an array).
  const original = (this as Record<string, unknown>)[key];
  if (original instanceof Uint8Array) {
    const bytes = Buffer.from(original.buffer, original.byteOffset, original.byteLength);
    return { $bytes: bytes.toString("base64") };
  }
  return value;
}

function reviveBytes(_key: string, value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    "$bytes" in value &&
    typeof value.$bytes === "string" &&
    Object.keys(value).length === 1
  ) {
    const bytes = Buffer.from(value.$bytes, "base64");
    // Buffer.from skips invalid characters and accepts incomplete groups.
    if (bytes.toString("base64") !== value.$bytes) throw new SyntaxError("invalid base64");
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return value;
}
