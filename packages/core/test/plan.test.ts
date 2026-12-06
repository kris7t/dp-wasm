import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkPlan } from "@dp-wasm/core";

void describe("checkPlan", () => {
  void it("says which test is invalid, whatever it is", () => {
    for (const [tests, which] of [
      [[null], "test number 1"],
      [[{ name: "t", maxScore: 1 }, undefined], "test number 2"],
      [["t"], "test number 1"],
      [[{ name: 1, maxScore: 1 }], "test number 1"],
      [[{ name: "t", maxScore: -1 }], 'test "t"'],
    ] as const) {
      const checked = checkPlan(tests, undefined);
      assert.ok(!checked.ok, JSON.stringify(tests));
      assert.ok(checked.problem.startsWith(`${which} is invalid: `), checked.problem);
    }
  });
});
