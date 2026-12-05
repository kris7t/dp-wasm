import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ProcessPool } from "@dp-wasm/node";

const options = { role: "student", memoryBytes: 1, outputBytes: 1, payloadBytes: 1 } as const;

void describe("ProcessPool", () => {
  void it(
    "releases a host process's uid when it fails to start",
    // As root, switching to uid 1 would succeed.
    { skip: process.getuid?.() === 0 && "runs as root" },
    async () => {
      // One uid, which a process that isn't root can't switch to: each start
      // fails, and only finds the uid free again if the last one released it.
      const pool = new ProcessPool({ user: { first: 1, last: 1 }, confine: "none", prestart: 0 });
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          await assert.rejects(pool.lease("popcorn", options), {
            message: /^the host process didn't start: spawn EPERM/,
          });
        }
      } finally {
        await pool.close();
      }
    },
  );
});
