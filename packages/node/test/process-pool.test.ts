import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";

import { ProcessPool } from "@dp-wasm/node";

const options = {
  role: "student",
  memoryBytes: 1,
  outputBytes: 1,
  payloadBytes: 1,
  artifactBytes: 1,
} as const;

void describe("ProcessPool", () => {
  void it(
    "releases a host process's uid when it fails to start",
    // As root, switching to uid 1 would succeed.
    { skip: process.getuid?.() === 0 && "runs as root" },
    async () => {
      // One uid, which a process that isn't root can't switch to: each start
      // fails, and only finds the uid free again if the last one released it.
      const pool = new ProcessPool({ user: { first: 1, last: 1 }, confine: "none" });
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

  void it("is confined only on the main thread, which owns the process's cgroups and uids", async () => {
    // Workers inherit `--conditions=source`, so they import the same sources.
    const worker = new Worker(
      `
      const { parentPort } = require("node:worker_threads");
      import("@dp-wasm/node").then(async ({ ProcessPool }) => {
        const report = [];
        try {
          new ProcessPool({ user: { first: 10, last: 11 }, confine: "none" });
        } catch (error) {
          report.push(error.message);
        }
        const pool = new ProcessPool({ user: "none", confine: "auto" });
        report.push(JSON.stringify((await pool.confinement()).cgroup));
        await pool.close();
        parentPort.postMessage(report);
      });
      `,
      { eval: true },
    );
    const report = await new Promise<string[]>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    await worker.terminate();
    assert.match(report[0] ?? "", /can only be handed out on the main thread/);
    assert.match(report[1] ?? "", /not on the main thread/);
  });

  void it("checks its confinement settings, wherever they come from", () => {
    assert.throws(
      () => new ProcessPool({ confine: "cgroups" as "cgroup", user: "none" }),
      /invalid confinement: "cgroups"/,
    );
    assert.throws(
      () => new ProcessPool({ confine: "none", user: { first: 0, last: 5 } }),
      /invalid sandbox user/,
    );
  });
});
