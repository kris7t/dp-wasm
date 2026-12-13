import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { describe, it } from "node:test";

import { decodeFrame, encodeFrame, FrameTooLargeError, frameReader } from "../src/frames.ts";
import { streamChannel } from "../src/ipc-channel.ts";

void describe("frames", () => {
  void it("round-trips JSON with byte arrays", () => {
    const message = { t: "res", result: { payload: new Uint8Array([0, 1, 255]), list: [1, "x"] } };
    const frame = encodeFrame(message);
    assert.equal(frame.readUInt32BE(0), frame.byteLength - 4);
    const decoded = decodeFrame(frame.subarray(4));
    assert.deepEqual(decoded, message);
  });

  void it("reassembles frames split across and joined in chunks", () => {
    const frames: unknown[] = [];
    const read = frameReader(1024, (body) => {
      frames.push(decodeFrame(body));
      return true;
    });
    const bytes = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: "two" })]);
    for (const byte of bytes) read(Buffer.from([byte]));
    read(Buffer.concat([encodeFrame([3]), encodeFrame(null)]));
    assert.deepEqual(frames, [{ a: 1 }, { b: "two" }, [3], null]);
  });

  void it("refuses an oversized frame from its header alone", () => {
    const read = frameReader(16, () => assert.fail("no frame expected"));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(17);
    assert.throws(() => {
      read(header);
    }, FrameTooLargeError);
  });
});

void describe("streamChannel", () => {
  void it("refuses limits that would limit nothing", () => {
    for (const [name, limit] of [
      ["maxMessageBytes", undefined],
      ["maxMessageBytes", NaN],
      ["maxQueuedBytes", 0],
      ["maxQueuedBytes", -1],
      ["maxQueuedBytes", 1.5],
    ] as const) {
      const options = { maxMessageBytes: 8, maxQueuedBytes: 8, [name]: limit as never };
      assert.throws(() => streamChannel(new PassThrough(), new PassThrough(), options), {
        name: "TypeError",
        message: `invalid ${name}: ${String(limit)}`,
      });
    }
  });

  void it("closes on an oversized message, reporting why", async () => {
    const stream = new PassThrough();
    const reasons: string[] = [];
    const channel = streamChannel(stream, new PassThrough(), {
      maxMessageBytes: 8,
      maxQueuedBytes: Infinity,
      onInvalid: (reason) => reasons.push(reason),
    });
    channel.onMessage(() => assert.fail("no message expected"));
    const closed = new Promise<void>((resolve) => {
      channel.onClose(resolve);
    });
    stream.write(encodeFrame("this message is too long"));
    await closed;
    assert.match(reasons.join(), /exceeds the limit of 8 bytes/);
    assert.ok(stream.destroyed);
  });

  void it("closes on invalid JSON", async () => {
    const stream = new PassThrough();
    const reasons: string[] = [];
    const channel = streamChannel(stream, new PassThrough(), {
      maxMessageBytes: Infinity,
      maxQueuedBytes: Infinity,
      onInvalid: (reason) => reasons.push(reason),
    });
    const closed = new Promise<void>((resolve) => {
      channel.onClose(resolve);
    });
    const body = Buffer.from("{");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.byteLength);
    stream.write(Buffer.concat([header, body]));
    await closed;
    assert.deepEqual(reasons, ["invalid message"]);
  });

  void it("closes when the other end doesn't read, reporting why", () => {
    const reasons: string[] = [];
    // Accepts the first chunk, and never another.
    const stuck = new Writable({ write: () => undefined });
    const channel = streamChannel(new PassThrough(), stuck, {
      maxMessageBytes: Infinity,
      maxQueuedBytes: 1_000,
      onInvalid: (reason) => reasons.push(reason),
    });
    let sent = 0;
    assert.throws(() => {
      for (;;) {
        channel.send("x".repeat(100));
        sent++;
      }
    });
    assert.deepEqual(reasons, ["the other end is not reading its messages"]);
    // The first message, then what fits behind it.
    assert.ok(sent > 1 && sent <= 12, `sent ${String(sent)}`);
    assert.ok(stuck.destroyed);
  });

  void it("sends a message of any size to an end that reads", async () => {
    const output = new PassThrough();
    const channel = streamChannel(new PassThrough(), output, {
      maxMessageBytes: Infinity,
      maxQueuedBytes: 100,
      onInvalid: () => assert.fail("not invalid"),
    });
    const received: Buffer[] = [];
    output.on("data", (chunk: Buffer) => received.push(chunk));
    channel.send("y".repeat(10_000));
    channel.send("small");
    await new Promise((resolve) => setImmediate(resolve));
    channel.send("y".repeat(10_000));
    await new Promise((resolve) => setImmediate(resolve));
    const all = Buffer.concat(received);
    assert.equal(all.byteLength, 3 * 4 + 2 * 10_002 + 7);
    channel.close();
  });
});
