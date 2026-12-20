import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as fc from "fast-check";

import { messageBytes } from "@dp-wasm/core";

/** A message as a channel between processes carries it (see `frames.ts` in `packages/node`). */
function json(value: unknown): number {
  const text = JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array ? { $bytes: Buffer.from(item).toString("base64") } : item,
  ) as string | undefined;
  return Buffer.byteLength(text ?? "");
}

const message = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.constant(null),
    fc.boolean(),
    fc.constant(undefined),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.string({ unit: "binary" }),
    fc.uint8Array(),
    fc.array(tie("value")),
    fc.dictionary(fc.string(), tie("value"), { noNullPrototype: true }),
  ),
}));

void describe("messageBytes", () => {
  void it("counts no more than JSON does", () => {
    fc.assert(
      fc.property(message.value, (value) => {
        assert.ok(messageBytes(value, Infinity) <= json(value));
      }),
    );
  });

  void it("counts a byte array's whole buffer", () => {
    assert.equal(messageBytes(new Uint8Array(new ArrayBuffer(1_000), 10, 1), Infinity), 1_000);
  });

  void it("refuses anything but JSON values and byte arrays", () => {
    const sparse: unknown[] = [];
    sparse[10] = 1;
    const extra = Object.assign([1], { x: 1 });
    for (const value of [
      new Map(),
      new Date(),
      new ArrayBuffer(1),
      new Int32Array(1),
      new Uint8Array(new SharedArrayBuffer(1)),
      new Error("x"),
      1n,
      sparse,
      extra,
      { nested: [new Set()] },
    ]) {
      assert.equal(messageBytes(value, Infinity), Infinity);
    }
  });

  void it("stops once over its limit, also in shared references and cycles", () => {
    let shared: unknown = "x";
    for (let i = 0; i < 64; i++) shared = [shared, shared];
    assert.equal(messageBytes(shared, 1_000_000), Infinity);
    const cycle: unknown[] = [];
    cycle.push(cycle);
    assert.equal(messageBytes(cycle, 1_000_000), Infinity);
    assert.equal(messageBytes(new Array(2 ** 32 - 1), 1_000_000), Infinity);
  });
});
