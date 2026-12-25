import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import { maxMessageBytes, MAX_DIAGNOSTICS, MAX_TEXT, type VmOutputChunk } from "@dp-wasm/core";
import { DEFAULT_LIMITS } from "@dp-wasm/model";
import { explore, simulate, type SimulationClock } from "../../core/test/simulation.ts";
import { decodeFrame, encodeFrame, FrameTooLargeError, frameReader } from "../src/frames.ts";
import { streamChannel } from "../src/ipc-channel.ts";

void describe("host message bounds", () => {
  function exitBytes(output: VmOutputChunk[]) {
    const exit = { reason: "crashed", detail: "\0".repeat(MAX_TEXT), output };
    const frame = encodeFrame({ t: "evt", name: "exited", params: { vmId: 1, exit } });
    return frame.readUInt32BE(0);
  }

  void it("fits one escaped byte per output chunk including its stream label", () => {
    const outputBytes = 256 * 1024;
    const limits = { ...DEFAULT_LIMITS, payloadBytes: 1, outputBytes };
    const output = Array<VmOutputChunk>(outputBytes).fill(["stderr", "\0"]);
    assert.ok(exitBytes(output) <= maxMessageBytes(limits).student);
  });

  void it("fits fragmented output from either stream across output budgets", () => {
    const chunk = fc.tuple(
      fc.constantFrom("stdout", "stderr"),
      fc.oneof(fc.constantFrom("\0", "\n", "x", "😀"), fc.string({ unit: "binary", minLength: 1 })),
    );
    fc.assert(
      fc.property(
        fc.array(chunk, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (chunks, repetitions) => {
          const outputBytes =
            repetitions * chunks.reduce((n, [, text]) => n + Buffer.byteLength(text), 0);
          // Measure the exact cost of appending the same group of chunks again
          // without allocating a large output array for every generated case.
          const once = exitBytes(chunks);
          const extra = exitBytes([...chunks, ...chunks]) - once;
          const limit = maxMessageBytes({ ...DEFAULT_LIMITS, outputBytes }).student;
          assert.ok(once + (repetitions - 1) * extra <= limit);
        },
      ),
    );
  });

  void it("fits a full exported submission with maximally escaped diagnostics", () => {
    const position = { line: 2 ** 31, column: 2 ** 31 };
    const diagnostics = Array<unknown>(MAX_DIAGNOSTICS).fill({
      message: "\0".repeat(MAX_TEXT),
      severity: "warning",
      from: position,
      to: position,
    });
    const artifact = new Uint8Array(DEFAULT_LIMITS.payloadBytes);
    const value = { ok: true, artifact, diagnostics };
    const frame = encodeFrame({ t: "res", id: 1, ok: true, result: { ok: true, value } });
    assert.ok(frame.readUInt32BE(0) <= maxMessageBytes(DEFAULT_LIMITS).student);
  });
});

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

  void it("delivers the same prefix at any chunk boundaries before an oversized header", () => {
    const message = fc.tuple(fc.string({ unit: "binary" }), fc.uint8Array());
    const messages = fc.array(message, { minLength: 1, maxLength: 8 });
    const sizes = fc.array(fc.integer({ min: 1, max: 64 }), { maxLength: 24, size: "max" });
    fc.assert(
      fc.property(messages, sizes, (values, chunks) => {
        const frames = values.map(encodeFrame);
        const limit = Math.max(...frames.map((frame) => frame.length - 4));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(limit + 1);
        const wire = Buffer.concat([...frames, header]);
        const seen: unknown[] = [];
        const read = frameReader(limit, (body) => {
          seen.push(decodeFrame(body));
          return true;
        });
        let offset = 0;
        for (const size of chunks) {
          if (offset + size >= wire.length) break;
          read(wire.subarray(offset, offset + size));
          offset += size;
        }
        assert.throws(() => {
          read(wire.subarray(offset));
        }, FrameTooLargeError);
        assert.deepEqual(seen, values);
      }),
    );
  });
});

/** A null action lets the current write finish, if any. */
async function checkWrites(
  clock: SimulationClock,
  actions: readonly (string | null)[],
  limit: number,
  initial: readonly string[] = [],
) {
  const started: Buffer[] = [];
  let complete!: () => void;
  const output = new Writable({
    write(frame: Buffer, _encoding, done) {
      started.push(frame);
      complete = done;
    },
  });
  const reasons: string[] = [];
  const channel = streamChannel(new PassThrough(), output, {
    maxMessageBytes: Infinity,
    maxQueuedBytes: limit,
    onInvalid: (reason) => reasons.push(reason),
  });
  let closes = 0;
  const closed = new Promise<void>((resolve) => {
    channel.onClose(() => {
      closes++;
      resolve();
    });
  });

  const order: (string | null)[] = [];
  const accepted: string[] = [];
  const state = { completed: 0, aborted: false };
  function send(message: string) {
    // Measure the actual bytes behind the active write, including the candidate.
    const waiting = [...accepted, message].slice(state.completed + 1).map(encodeFrame);
    if (state.aborted || Buffer.concat(waiting).length > limit) {
      assert.throws(() => {
        channel.send(message);
      }, /channel closed/);
      state.aborted = true;
      assert.ok(output.destroyed);
      assert.equal(closes, 1);
    } else {
      channel.send(message);
      accepted.push(message);
    }
  }

  for (const message of initial) send(message);
  await Promise.all(
    actions.map(async (action) => {
      await new Promise<void>((resolve) => {
        clock.after(1, resolve);
      });
      order.push(action);
      if (action !== null) send(action);
      else if (!state.aborted && state.completed < accepted.length) {
        complete();
        state.completed++;
      }
    }),
  );

  channel.close();
  assert.throws(() => {
    channel.send("after close");
  }, /channel closed/);
  if (!state.aborted) {
    for (let i = state.completed; i < accepted.length; i++) {
      assert.equal(closes, 0);
      complete();
    }
    assert.deepEqual(started, accepted.map(encodeFrame));
  } else {
    assert.deepEqual(started, accepted.slice(0, state.completed + 1).map(encodeFrame));
  }
  assert.deepEqual(reasons, state.aborted ? ["the other end is not reading its messages"] : []);
  await closed;
  assert.equal(closes, 1);
  return { order, accepted: accepted.slice(initial.length) };
}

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

  void it("delivers only complete, valid frames before bad encodings, EOF or stream errors", async () => {
    const fault = fc.constantFrom("utf8", "base64", "eof", "input error", "output error");
    const sizes = fc.array(fc.integer({ min: 1, max: 16 }), { maxLength: 24 });
    await fc.assert(
      fc.asyncProperty(fc.uint8Array(), fault, fc.nat(), sizes, async (bytes, error, n, chunks) => {
        const input = new PassThrough();
        const output = new PassThrough();
        const seen: unknown[] = [];
        const invalid: string[] = [];
        const channel = streamChannel(input, output, {
          maxMessageBytes: 1024,
          maxQueuedBytes: 1024,
          onInvalid: (reason) => invalid.push(reason),
        });
        channel.onMessage((message) => seen.push(message));
        let closes = 0;
        const closed = new Promise<void>((resolve) => {
          channel.onClose(() => {
            closes++;
            resolve();
          });
        });
        const first = encodeFrame(bytes);
        const next = encodeFrame("next");
        let tail: Buffer;
        if (error === "utf8") {
          const bad = encodeFrame("x");
          bad[5] = 0xff; // Between quotes, so replacement would produce valid JSON.
          tail = Buffer.concat([bad, next]);
        } else if (error === "base64") {
          const bad = encodeFrame({ $bytes: Buffer.from(bytes).toString("base64") + "!" });
          tail = Buffer.concat([bad, next]);
        } else {
          tail = next.subarray(0, 1 + (n % (next.length - 1)));
        }
        const wire = Buffer.concat([first, tail]);
        let offset = 0;
        for (const size of chunks) {
          if (offset >= wire.length || input.destroyed) break;
          input.write(wire.subarray(offset, offset + size));
          offset += size;
        }
        if (!input.destroyed) input.write(wire.subarray(offset));
        if (error === "input error") input.destroy(new Error(error));
        else if (error === "output error") output.destroy(new Error(error));
        else if (!input.destroyed) input.end();
        await closed;
        channel.close();
        assert.deepEqual(seen, [bytes]);
        assert.deepEqual(
          invalid,
          error === "utf8" || error === "base64" ? ["invalid message"] : [],
        );
        assert.equal(closes, 1);
        assert.ok(input.destroyed && output.destroyed);
      }),
    );
  });

  void it("counts the next frame against the waiting byte limit even as a write completes", async () => {
    // The first write is exempt, however large. Behind it two 7-byte
    // frames fit exactly, while 7 + 8 is one byte too many.
    const runs = await explore((clock) =>
      checkWrites(clock, [null, "b", "cc"], 14, ["a large message", "a"]),
    );
    assert.equal(new Set(runs.map(({ order }) => order.join())).size, 6);
    for (const { order, accepted } of runs) {
      // If the 8-byte frame comes first the channel closes immediately.
      // Otherwise exactly one of the two new frames can be accepted.
      const firstSend = order.find((e) => e !== null);
      assert.deepEqual(accepted, order[0] === "cc" ? [] : [firstSend], order.join());
    }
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

  void it("bounds queued bytes and drains accepted frames in order on normal close", async () => {
    const action = fc.option(fc.string({ unit: "binary", maxLength: 10 }), { freq: 3 });
    const actions = fc.array(action, { minLength: 2, maxLength: 20, size: "max" });
    await fc.assert(
      fc.asyncProperty(
        actions,
        fc.integer({ min: 1, max: 128 }),
        fc.nat(),
        async (events, limit, seed) => {
          await simulate(seed, (clock) => checkWrites(clock, events, limit));
        },
      ),
    );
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
