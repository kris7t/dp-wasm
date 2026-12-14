import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import { decodeBase64, toBase64 } from "../src/base64.ts";

void describe("decodeBase64", () => {
  void it("round-trips canonical encodings and rejects whitespace and missing padding", () => {
    fc.assert(
      fc.property(fc.uint8Array(), fc.nat(), (bytes, position) => {
        const encoded = Buffer.from(bytes).toString("base64");
        assert.equal(toBase64(bytes), encoded);
        assert.deepEqual(decodeBase64(encoded, bytes.length), { kind: "decoded", bytes });
        const at = position % (encoded.length + 1);
        const spaced = encoded.slice(0, at) + " " + encoded.slice(at);
        // Leave room for another group so the size check alone cannot reject it.
        assert.equal(decodeBase64(spaced, bytes.length + 3).kind, "invalid");
        if (encoded.endsWith("=")) {
          assert.equal(decodeBase64(encoded.replace(/=+$/, ""), bytes.length).kind, "invalid");
        }
      }),
    );
  });

  void it("decodes within the limit", () => {
    assert.deepEqual(decodeBase64("AQID", 3), {
      kind: "decoded",
      bytes: new Uint8Array([1, 2, 3]),
    });
    assert.deepEqual(decodeBase64("AQ==", 1), { kind: "decoded", bytes: new Uint8Array([1]) });
  });

  void it("refuses bytes over the limit that base64's length can't tell", () => {
    // Four characters, as for 1 byte, but 3 bytes.
    assert.deepEqual(decodeBase64("AQID", 1), { kind: "too_large" });
    assert.deepEqual(decodeBase64("AQID", 2), { kind: "too_large" });
    assert.deepEqual(decodeBase64("AQIDBA==", 3), { kind: "too_large" });
  });

  void it("refuses oversized and malformed input", () => {
    assert.deepEqual(decodeBase64("AQIDBAUG", 3), { kind: "too_large" });
    assert.deepEqual(decodeBase64("!!!!", 3), { kind: "invalid" });
  });
});
