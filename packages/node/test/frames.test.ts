import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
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
    const read = frameReader(1024, (body) => frames.push(decodeFrame(body)));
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
  void it("closes on an oversized message, reporting why", async () => {
    const stream = new PassThrough();
    const reasons: string[] = [];
    const channel = streamChannel(stream, new PassThrough(), {
      maxMessageBytes: 8,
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
});
