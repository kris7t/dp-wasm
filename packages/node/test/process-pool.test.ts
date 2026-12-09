import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";

import { Leases } from "@dp-wasm/core";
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
          const leases = new Leases(pool.forJob(), "popcorn", { scopes: { student: "vm" } });
          await assert.rejects(leases.lease(options).vm, {
            message: /^the host process didn't start: spawn EPERM/,
          });
          await leases.close();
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

  void it("starts no host process for a job once it is closed", async () => {
    const pool = new ProcessPool({ user: "none", confine: "none" });
    const job = pool.forJob();
    // Takes the job's turn, then the pool closes before it starts a process.
    await job.turn(new AbortController().signal);
    await pool.close();
    await assert.rejects(job.start("student", "vm", new AbortController().signal).ready, {
      message: "process pool is closed",
    });
    await job.release();
  });

  void it("releases a job waiting for its turn without waiting for it", async () => {
    const pool = new ProcessPool({ jobs: 1, user: "none", confine: "none" });
    // Gets the pool's one turn.
    const first = pool.forJob();
    await first.turn(new AbortController().signal);
    // Waits for that turn, until it is released.
    const second = pool.forJob();
    const waiting = second.turn(new AbortController().signal);
    const timeout = new Promise((resolve) => setTimeout(resolve, 1_000, "pending"));
    assert.equal(
      await Promise.race([second.release().then(() => "released"), timeout]),
      "released",
    );
    await assert.rejects(waiting, { message: "the job's VMs are closed" });
    await first.release();
    await pool.close();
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
