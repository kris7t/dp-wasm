import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isExactScore, Required, roundScore, sumScores } from "@dp-wasm/protocol";

void describe("scores", () => {
  void it("are exact to a micropoint", () => {
    for (const score of [0, 1, 0.1, 0.000001, 123.456789, 1e6]) {
      assert.ok(isExactScore(score), String(score));
    }
    for (const score of [1e-7, 1e-10, 1 / 3, 0.1 + 0.2, NaN, Infinity]) {
      assert.ok(!isExactScore(score), String(score));
    }
  });

  void it("refuse a requirement finer than a micropoint, which zero points could meet", () => {
    assert.ok(!Required.safeParse(1e-10).success);
    assert.ok(Required.safeParse(0.000001).success);
  });

  void it("round what a grader computes to a micropoint, within the test's range", () => {
    assert.equal(roundScore(1 - 0.9, 1), 0.1);
    assert.equal(roundScore(0.1 + 0.2, 0.3), 0.3);
    assert.equal(roundScore(1 / 3, 1), 0.333333);
    assert.equal(roundScore(3, 5), 3);
    assert.equal(roundScore(-1, 5), 0);
    assert.equal(roundScore(7, 5), 5);
    assert.equal(roundScore(1, 0), 0);
    assert.equal(roundScore(1e-7, 5), 0);
  });

  void it("treat a non-finite score as zero", () => {
    assert.equal(roundScore(Number.NaN, 5), 0);
    assert.equal(roundScore(Number.POSITIVE_INFINITY, 5), 0);
  });

  void it("sum exactly", () => {
    assert.equal(sumScores([0.1, 0.2]), 0.3);
    assert.equal(sumScores(Array.from({ length: 10 }, () => 0.1)), 1);
    assert.equal(sumScores([]), 0);
  });
});
