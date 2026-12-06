import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { memoryProblem, type RuntimeInfo } from "@dp-wasm/core";

const MiB = 1024 * 1024;
const runtime: RuntimeInfo = {
  id: "wasm",
  memoryBytes: { min: 64 * MiB, max: 2048 * MiB, step: MiB },
};

void describe("memoryProblem", () => {
  void it("accepts memory within the range, in whole steps", () => {
    for (const bytes of [64 * MiB, 65 * MiB, 2048 * MiB]) {
      assert.equal(memoryProblem(runtime, bytes), undefined);
    }
  });

  void it("says what the runtime takes, and what it was given, exactly", () => {
    const takes = "wasm takes 64 MiB to 2 GiB, in multiples of 1 MiB";
    assert.equal(memoryProblem(runtime, 63 * MiB), `${takes}, not 63 MiB`);
    assert.equal(memoryProblem(runtime, 2049 * MiB), `${takes}, not 2049 MiB`);
    assert.equal(memoryProblem(runtime, 64 * MiB + 512), `${takes}, not 67109376 bytes`);
    assert.equal(memoryProblem(runtime, 100 * MiB + 1024), `${takes}, not 102401 KiB`);
    assert.equal(memoryProblem(runtime, 0), `${takes}, not 0 bytes`);
  });
});
