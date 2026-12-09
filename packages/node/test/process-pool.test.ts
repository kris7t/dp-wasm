import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";

import type { HostLosses, Vm, VmExit, VmOwner } from "@dp-wasm/core";
import { ProcessPool } from "@dp-wasm/node";

import type { JobSandbox } from "../src/confinement.ts";
import type { HostProcess, Teardown } from "../src/host.ts";
import { HostedVm, VM_STOP_MS, type VmHost } from "../src/hosted-vm.ts";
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

/** A VM that exits only when told to, from a host that records its kills. */
function fakeHosted(ownsHost: boolean, teardown: Teardown = { complete: true }) {
  const { promise: exited, resolve: exit } = Promise.withResolvers<VmExit>();
  const kills: (string | undefined)[] = [];
  const host: VmHost = {
    role: "student",
    kill: (reason) => kills.push(reason),
    torndown: Promise.resolve(teardown),
  };
  const vm = { runtime: "fake", exited, dispose: () => undefined } as unknown as Vm;
  const log: string[] = [];
  const hosted = new HostedVm(vm, host, { ownsHost, log: (message) => log.push(message) });
  return { hosted, exit, kills, log };
}

void describe("HostedVm", () => {
  void it("kills its host process if a disposed VM doesn't stop in time", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { hosted, kills, log } = fakeHosted(false);
    hosted.dispose();
    hosted.dispose();
    t.mock.timers.tick(VM_STOP_MS - 1);
    assert.deepEqual(kills, []);
    t.mock.timers.tick(1);
    assert.deepEqual(kills, [`killed: a VM didn't stop within ${String(VM_STOP_MS)} ms`]);
    assert.match(log.join("\n"), /killed a student host process: a VM didn't stop/);
  });

  void it("leaves its host process alone if a disposed VM stops in time", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { hosted, exit, kills } = fakeHosted(false);
    hosted.dispose();
    exit({ reason: "disposed" });
    assert.deepEqual(await hosted.exited, { reason: "disposed" });
    t.mock.timers.tick(VM_STOP_MS);
    assert.deepEqual(kills, []);
  });

  void it("exits once its own host process is torn down", async () => {
    const { hosted, exit, kills } = fakeHosted(true);
    exit({ reason: "crashed" });
    assert.deepEqual(await hosted.exited, { reason: "crashed" });
    assert.deepEqual(kills, [undefined]);
  });

  void it("ends unconfirmed if its own host process's teardown is incomplete", async () => {
    const { hosted, exit } = fakeHosted(true, { complete: false, reason: "its cgroup remains" });
    exit({ reason: "disposed" });
    assert.deepEqual(await hosted.exited, {
      reason: "unconfirmed",
      detail: "the sandbox host process may still run: its cgroup remains",
    });
  });
});

void describe("PoolJob", () => {
  void it("has a VM of a host of its own end with that host's teardown", async () => {
    const host = {
      role: "student",
      kill: () => undefined,
      torndown: Promise.resolve({ complete: false, reason: "its cgroup remains" }),
      ready: Promise.resolve(),
      provider: { onHostLost: () => undefined },
    } as unknown as HostProcess;
    const exit = Promise.withResolvers<VmExit>();
    const vm = {
      runtime: "fake",
      exited: exit.promise,
      dispose: () => {
        exit.resolve({ reason: "disposed" });
      },
    } as unknown as Vm;
    const job = new PoolJob(
      { student: "vm" },
      {
        turn: () => Promise.resolve(undefined as unknown as JobSandbox),
        release: () => Promise.resolve(),
        spawn: () => host,
        // The host's client creates the VM, then the lease fails.
        leaseFrom: (_host, _runtime, _options, hosting) => {
          hosting.adopt(vm);
          return Promise.reject(new Error("no VM"));
        },
        log: () => undefined,
      },
    );
    const { own, adopted } = owner();
    await assert.rejects(job.lease("popcorn", options, own), { message: "no VM" });
    // Its owner disposes of it: it ended once its host was torn down, or not.
    adopted[0]?.dispose();
    assert.deepEqual(await adopted[0]?.exited, {
      reason: "unconfirmed",
      detail: "the sandbox host process may still run: its cgroup remains",
    });
  });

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
