import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { clampScore } from "@dp-wasm/protocol";

void describe("clampScore", () => {
  void it("keeps scores within range", () => {
    assert.equal(clampScore(3, 5), 3);
    assert.equal(clampScore(5, 5), 5);
  });

  void it("clamps out-of-range scores", () => {
    assert.equal(clampScore(-1, 5), 0);
    assert.equal(clampScore(7, 5), 5);
  });

  void it("treats non-finite input as zero", () => {
    assert.equal(clampScore(Number.NaN, 5), 0);
    assert.equal(clampScore(Number.POSITIVE_INFINITY, 5), 0);
    assert.equal(clampScore(1, 0), 0);
  });
});
