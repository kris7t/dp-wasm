import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decodeBase64 } from "../src/base64.ts";

void describe("decodeBase64", () => {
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
