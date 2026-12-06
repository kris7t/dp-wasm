import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PopcornRuntime } from "../src/adapter.ts";

const MiB = 1024 * 1024;

void describe("PopcornRuntime", () => {
  // No bundle there: memory is checked before it is loaded.
  const runtime = new PopcornRuntime({ bundleUrl: new URL("file:///nonexistent/") });
  const boot = (memoryBytes: number) =>
    runtime.boot({
      role: "student",
      memoryBytes,
      outputBytes: 1,
      payloadBytes: 1,
      artifactBytes: 1,
    });

  void it("rejects memory it can't enforce instead of changing it", async () => {
    for (const [memoryBytes, given] of [
      [32 * MiB, "32 MiB"],
      [4096 * MiB, "4 GiB"],
      [100_000_000, "100000000 bytes"],
    ] as const) {
      await assert.rejects(boot(memoryBytes), {
        message: `invalid VM memory: popcorn takes 64 MiB to 2 GiB, in multiples of 1 MiB, not ${given}`,
      });
    }
  });
});
