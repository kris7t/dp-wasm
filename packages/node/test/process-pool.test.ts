import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";

import type { HostLosses, Vm, VmOwner } from "@dp-wasm/core";
import { ProcessPool } from "@dp-wasm/node";

import type { JobSandbox } from "../src/confinement.ts";
import type { HostProcess } from "../src/host.ts";
import { PoolJob } from "../src/pool-job.ts";

/** Owns a VM leased directly: takes it on as it is, and records it. */
function owner(signal: AbortSignal = new AbortController().signal) {
  const adopted: Vm[] = [];
  const own: VmOwner = {
    signal,
    adopt: (vm) => {
      adopted.push(vm);
      return vm;
    },
  };
  return { own, adopted };
}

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
          await assert.rejects(pool.lease("popcorn", options, owner().own), {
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

  void it("starts no host process for a job once it is closed", async () => {
    const pool = new ProcessPool({ user: "none", confine: "none" });
    const job = pool.forJob({ student: "vm" });
    // Takes the job's turn, then gives up before starting a process.
    await assert.rejects(
      job.lease("popcorn", options, owner(AbortSignal.abort(new Error("aborted"))).own),
      {
        message: "aborted",
      },
    );
    await pool.close();
    await assert.rejects(job.lease("popcorn", options, owner().own), {
      message: "process pool is closed",
    });
    await job.close();
  });

  void it("closes a job waiting for its turn without waiting for it", async () => {
    const pool = new ProcessPool({ jobs: 1, user: "none", confine: "none" });
    // Gets the pool's one turn, then gives up waiting for a process.
    const first = pool.forJob({ student: "vm" });
    const aborted = AbortSignal.abort(new Error("aborted"));
    await assert.rejects(first.lease("popcorn", options, owner(aborted).own), {
      message: "aborted",
    });
    await new Promise((resolve) => setImmediate(resolve));
    // Waits for that turn, until it is closed.
    const second = pool.forJob({ student: "vm" });
    const waiting = second.lease("popcorn", options, owner().own);
    const timeout = new Promise((resolve) => setTimeout(resolve, 1_000, "pending"));
    assert.equal(await Promise.race([second.close().then(() => "closed"), timeout]), "closed");
    await assert.rejects(waiting, { message: "the job's VMs are closed" });
    await first.close();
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

void describe("PoolJob", () => {
  void it("reports its host processes lost, VMs or not", async () => {
    let report: ((losses: HostLosses) => void) | undefined;
    const host = {
      role: "student",
      kill: () => undefined,
      torndown: new Promise(() => undefined),
      ready: Promise.resolve(),
      provider: {
        onHostLost: (handler: (losses: HostLosses) => void) => {
          report = handler;
        },
      },
    } as unknown as HostProcess;
    const job = new PoolJob(
      {},
      {
        turn: () => Promise.resolve(undefined as unknown as JobSandbox),
        release: () => Promise.resolve(),
        spawn: () => host,
        leaseFrom: () => Promise.reject(new Error("no VM")),
        log: () => undefined,
      },
    );
    const losses: HostLosses[] = [];
    job.onHostLost((lost) => losses.push(lost));
    await assert.rejects(job.lease("popcorn", options, owner().own), { message: "no VM" });
    await host.ready;
    report?.({ student: "exited" });
    assert.deepEqual(losses, [{ student: "exited" }]);
  });
});
