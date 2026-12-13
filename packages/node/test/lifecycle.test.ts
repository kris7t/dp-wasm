/** Exercise the coordinator through its process, channel, confinement and timer adapters. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as z from "zod";

import { type Channel, type Clock, runJob, vmOptions, type VmOwner } from "@dp-wasm/core";
import { DEFAULT_ISOLATION, DEFAULT_LIMITS } from "@dp-wasm/model";

import { JobCgroup, SandboxCgroup } from "../src/cgroup.ts";
import { JobSandbox } from "../src/confinement.ts";
import { VM_STOP_MS } from "../src/hosted-vm.ts";
import { Pool, type PoolEnvironment } from "../src/process-pool.ts";
import { replay } from "./simulation.ts";

const options = vmOptions("student", DEFAULT_LIMITS);
const owner = (): VmOwner => ({ signal: new AbortController().signal, adopt: (vm) => vm });

interface Scenario {
  userAfter?: number;
  exitAfter?: number;
  ignore?: "lease" | "ping" | "compile" | "dispose";
  breach?: boolean;
  removalFails?: boolean;
  noProcessExit?: boolean;
}

const Request = z.object({
  id: z.int(),
  method: z.string(),
  params: z.object({ vmId: z.int() }).nullable(),
});

/** The host has its own channel and VM id space for each process. */
function channel(clock: Clock, script: Scenario, events: string[]): Channel {
  let receive: (message: unknown) => void;
  let end: () => void;
  let closed = false;
  const deliver = (message: unknown) => {
    if (!closed) receive(message);
  };
  return {
    onMessage(handler) {
      receive = handler;
    },
    onClose(handler) {
      end = handler;
    },
    close() {
      if (closed) return;
      closed = true;
      end();
    },
    send(message) {
      const { id, method, params } = Request.parse(message);
      events.push(method);
      if (method === script.ignore) return;
      const reply = (result: unknown) => {
        deliver({ t: "res", id, ok: true, result });
      };
      if (method === "dispose") {
        const vmId = params?.vmId;
        assert.ok(vmId !== undefined);
        clock.after(script.exitAfter ?? 1, () => {
          const report = (vmId: number) => {
            deliver({ t: "evt", name: "exited", params: { vmId, exit: { reason: "disposed" } } });
          };
          report(vmId);
          reply(null);
          // No live VM remains to carry this breach back to the job.
          if (script.breach) report(vmId + 1);
        });
      } else if (method === "compile") {
        clock.after(1, () => {
          reply({ ok: true, value: { ok: false, diagnostics: ["compile failed"] } });
        });
      } else {
        assert.ok(method === "ping" || method === "lease");
        clock.after(1, () => {
          reply(null);
        });
      }
    },
  };
}

/** The OS confirms process exit and cgroup removal separately, even after a VM reported exit. */
function fixture(clock: Clock, script: Scenario) {
  const events: string[] = [];
  const log: string[] = [];
  let pid = 0;
  class Group extends SandboxCgroup {
    override add() {
      events.push("confined");
      return Promise.resolve();
    }
  }
  class Job extends JobCgroup {
    override kill() {
      return Promise.resolve();
    }
    override remove() {
      events.push("job removed");
      return Promise.resolve(true);
    }
  }
  const env: PoolEnvironment = {
    clock,
    heartbeat(ms, handler) {
      const beat = () => {
        cancel = clock.after(ms, beat);
        handler();
      };
      let cancel = clock.after(ms, beat);
      return () => {
        cancel();
      };
    },
    landlock: () => Promise.resolve({ unavailable: "simulation" }),
    confiner: () => ({
      confinement: () => Promise.resolve({ users: null, cgroup: { unavailable: "simulation" } }),
      forJob: () =>
        new JobSandbox({
          user: () => {
            events.push("user");
            const user = { uid: 42, gid: 42 };
            const delay = script.userAfter;
            if (delay === undefined) return Promise.resolve(user);
            return new Promise<typeof user>((resolve) => {
              clock.after(delay, () => {
                resolve(user);
              });
            });
          },
          releaseUser: () => events.push("release"),
          jobCgroup: () => Promise.resolve(new Job("job")),
          hostCgroup: () => Promise.resolve(new Group("host")),
          removeHostCgroup: () =>
            new Promise<boolean>((resolve) => {
              clock.after(2, () => {
                events.push(script.removalFails ? "remains" : "removed");
                resolve(!script.removalFails);
              });
            }),
          log: (message) => log.push(message),
        }),
    }),
    spawn() {
      events.push("spawn");
      let exited: () => void;
      return {
        pid: ++pid,
        onExit(handler) {
          exited = handler;
        },
        kill() {
          events.push("kill");
          if (!script.noProcessExit)
            clock.after(1, () => {
              events.push("exit");
              exited();
            });
        },
        connect: () => channel(clock, script, events),
      };
    },
  };
  const pool = new Pool(
    {
      readPaths: [],
      confine: "none",
      user: "none",
      leaseTimeoutMs: 15000,
      log: (message) => log.push(message),
    },
    env,
  );
  return { pool, events, log };
}

const seeds = [1, 1000, 2000, 3000, 4000, 5000];

void describe("sandbox lifecycle under determined", () => {
  void it("releases the user exactly once when shutdown races host startup", async () => {
    const spawned = new Set<boolean>();
    for (const seed of seeds) {
      const events = await replay(seed, async (clock) => {
        const { pool, events } = fixture(clock, { userAfter: 5 });
        const job = pool.forJob();
        const rejected = assert.rejects(job.lease("fake", options, owner()), /stopped/);
        const shutdown = Promise.withResolvers<undefined>();
        clock.after(5, () => {
          events.push("closing");
          shutdown.resolve(undefined);
        });
        await shutdown.promise;
        await job.close();
        await rejected;
        await pool.close();
        return events;
      });
      assert.equal(events.filter((e) => e === "release").length, 1);
      if (events.includes("spawn")) {
        assert.ok(events.indexOf("spawn") < events.indexOf("closing"));
        assert.ok(events.includes("removed"));
        assert.ok(events.indexOf("removed") < events.indexOf("release"));
      }
      spawned.add(events.includes("spawn"));
    }
    assert.equal(spawned.size, 2, "shutdown both before and after spawn");
  });

  void it("waits for process teardown when a VM exit races its disposal bound", async () => {
    const outcomes = new Set<boolean>();
    for (const seed of seeds) {
      const { events, log } = await replay(seed, async (clock) => {
        const { pool, events, log } = fixture(clock, { exitAfter: VM_STOP_MS });
        const job = pool.forJob({ student: "vm" });
        const first = await job.lease("fake", options, owner());
        first.dispose();
        first.dispose();
        const second = job.lease("fake", options, owner());
        await first.exited;
        assert.ok(events.includes("removed"));
        await second;
        await job.close();
        await pool.close();
        return { events, log };
      });
      assert.deepEqual(
        events.filter((e) => e !== "ping"),
        [
          "user",
          "spawn",
          "confined",
          "lease",
          "dispose",
          "kill",
          "exit",
          "removed",
          "release",
          "user",
          "spawn",
          "confined",
          "lease",
          "kill",
          "exit",
          "removed",
          "release",
          "job removed",
        ],
      );
      outcomes.add(log.some((line) => line.includes("didn't stop")));
    }
    assert.equal(outcomes.size, 2, "both the disposal timer and the VM must win a race");
  });

  for (const ignore of ["ping", "lease"] as const) {
    void it(`stops a host ignoring ${ignore}`, async () => {
      await replay(1, async (clock) => {
        const { pool, events, log } = fixture(clock, { ignore });
        const job = pool.forJob();
        const lease = job.lease("fake", options, owner());
        if (ignore === "ping") {
          const vm = await lease;
          assert.equal((await vm.exited).reason, "host_lost");
        } else await assert.rejects(lease, /no VM became available/);
        await job.close();
        await pool.close();
        assert.equal(events.filter((e) => e === "kill").length, 1);
        assert.ok(events.includes("release"));
        assert.ok(clock.now() >= 10000);
        return { events, log };
      });
    });
  }

  for (const script of [
    { breach: true },
    { breach: true, removalFails: true },
    { ignore: "compile" },
    { ignore: "dispose", noProcessExit: true },
  ] as const satisfies readonly Scenario[]) {
    void it(`grades and releases a job with ${JSON.stringify(script)}`, async () => {
      const outcome = await replay(2, async (clock) => {
        const { pool, events, log } = fixture(clock, script);
        const result = await runJob(
          pool,
          {
            runtime: "fake",
            submission: "test",
            source: "",
            fileName: "test",
            maxBytes: 100,
            limits: { ...DEFAULT_LIMITS, compileTimeoutMs: 250 },
            isolation: DEFAULT_ISOLATION,
            graders: [],
          },
          clock,
        );
        await pool.close();
        return { events, log, result, failed: pool.failed.aborted };
      });
      const { events, result, failed } = outcome;
      if ("removalFails" in script) {
        assert.equal(failed, true);
        assert.equal(result.status, "infrastructure_error");
        assert.ok(!events.includes("release"));
        assert.equal(events.filter((e) => e === "spawn").length, 1);
      } else if ("ignore" in script && script.ignore === "compile") {
        assert.equal(result.status, "compile_error");
        assert.match(result.compile.diagnostics.join(" "), /timed out/);
        assert.equal(result.durationMs, 255);
      } else {
        assert.equal(result.status, "infrastructure_error");
        assert.match(result.error ?? "", /Lost a host process twice/);
        assert.equal(events.filter((e) => e === "spawn").length, 2);
        assert.equal(events.filter((e) => e === "release").length, 2);
        assert.ok(events.indexOf("release") < events.lastIndexOf("spawn"));
        if ("noProcessExit" in script) {
          assert.ok(!events.includes("exit"));
          assert.ok(events.includes("ping"));
          assert.ok(result.durationMs >= 15000);
        }
      }
    });
  }
});
