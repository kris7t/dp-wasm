/** Exercise the coordinator through its process, channel, confinement and timer adapters. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as z from "zod";

import {
  type Channel,
  type Clock,
  type JobSpec,
  runJob,
  TeardownError,
  vmOptions,
  type VmOwner,
} from "@dp-wasm/core";
import { DEFAULT_ISOLATION, DEFAULT_LIMITS } from "@dp-wasm/model";

import { JobCgroup, SandboxCgroup } from "../src/cgroup.ts";
import { JobSandbox } from "../src/confinement.ts";
import { VM_STOP_MS } from "../src/hosted-vm.ts";
import { Pool, type PoolEnvironment } from "../src/process-pool.ts";
import { explore, replay } from "../../core/test/simulation.ts";

const options = vmOptions("student", DEFAULT_LIMITS);
const owner = (): VmOwner => ({ signal: new AbortController().signal, adopt: (vm) => vm });

const spec: JobSpec = {
  runtime: "fake",
  submission: "test",
  source: "",
  fileName: "test",
  maxBytes: 100,
  limits: { ...DEFAULT_LIMITS, compileTimeoutMs: 250 },
  isolation: DEFAULT_ISOLATION,
  graders: [],
};

interface Scenario {
  userAfter?: number;
  exitAfter?: number;
  ignore?: "lease" | "ping" | "compile" | "dispose";
  breach?: boolean;
  firstHostOnly?: "unexpected exit" | "grader request";
  removalFails?: boolean;
  jobRemovalFails?: boolean;
  confinement?: "none" | "failed" | "confined";
  processExitAfter?: number | "never";
}

const Request = z.object({
  id: z.int(),
  method: z.string(),
  params: z.object({ vmId: z.int() }).nullable(),
});

/** The host has its own channel and VM id space for each process. */
function channel(clock: Clock, script: Scenario, events: string[], pid: number): Channel {
  const fault = pid === 1 ? script.firstHostOnly : undefined;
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
          if (script.breach || fault === "unexpected exit") report(vmId + 1);
        });
      } else if (method === "compile") {
        clock.after(1, () => {
          if (fault === "grader request") {
            deliver({ t: "req", id, method: "graderRequest", params: { vmId: params?.vmId } });
          }
          reply({ ok: true, value: { ok: false, diagnostics: [fault ?? "compile failed"] } });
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
function fixture(clock: Clock, script: Scenario, jobs = 1) {
  const events: string[] = [];
  const log: string[] = [];
  let nextPid = 1;
  let nextUid = 42;
  class Group extends SandboxCgroup {
    override add() {
      if (script.confinement === "failed") return Promise.reject(new Error("not confined"));
      events.push("confined");
      return Promise.resolve();
    }
  }
  class Job extends JobCgroup {
    override kill() {
      return Promise.resolve();
    }
    override remove() {
      events.push(script.jobRemovalFails ? "job remains" : "job removed");
      return Promise.resolve(!script.jobRemovalFails);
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
            const uid = nextUid++;
            const user = { uid, gid: uid };
            const delay = script.userAfter;
            if (delay === undefined) return Promise.resolve(user);
            return new Promise<typeof user>((resolve) => {
              clock.after(delay, () => {
                resolve(user);
              });
            });
          },
          releaseUser: () => events.push("release"),
          jobCgroup: () => Promise.resolve(script.confinement === "none" ? null : new Job("job")),
          hostCgroup: () => Promise.resolve(new Group("host")),
          removeHostCgroup: () =>
            new Promise<boolean>((resolve) => {
              events.push("removing");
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
      const pid = nextPid++;
      let exited: () => void;
      return {
        pid,
        onExit(handler) {
          exited = handler;
        },
        kill() {
          events.push("kill");
          if (script.processExitAfter !== "never")
            clock.after(script.processExitAfter ?? 1, () => {
              events.push("exit");
              exited();
            });
        },
        connect: () => channel(clock, script, events, pid),
      };
    },
  };
  const pool = new Pool(
    {
      jobs,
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

void describe("sandbox lifecycle under determined", () => {
  void it("releases the user exactly once when shutdown races host startup", async () => {
    const spawned = new Set<boolean>();
    const runs = await explore(async (clock) => {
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
    for (const events of runs) {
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
    const runs = await explore(async (clock) => {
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
    for (const { events, log } of runs) {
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
          "removing",
          "removed",
          "release",
          "user",
          "spawn",
          "confined",
          "lease",
          "kill",
          "exit",
          "removing",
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
    { ignore: "dispose", processExitAfter: "never" },
  ] as const satisfies readonly Scenario[]) {
    void it(`grades and releases a job with ${JSON.stringify(script)}`, async () => {
      const outcome = await replay(2, async (clock) => {
        const { pool, events, log } = fixture(clock, script);
        const result = await runJob(pool, spec, clock);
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
        if ("processExitAfter" in script) {
          assert.ok(!events.includes("exit"));
          assert.ok(events.includes("ping"));
          assert.ok(result.durationMs >= 15000);
        }
      }
    });
  }
});

void describe("evidence for sandbox reuse", () => {
  for (const confinement of ["none", "failed", "confined"] as const) {
    void it(`releases a uid exactly once after all its resources are gone (confinement ${confinement})`, async () => {
      const group = confinement !== "none";
      const needsExit = confinement !== "confined";
      for (const removalFails of group ? [true, false] : [false]) {
        for (const processExitAfter of [1, 5000, 5003, "never"] as const) {
          const script = { confinement, removalFails, processExitAfter };
          const runs = await explore(async (clock) => {
            const { pool, events } = fixture(clock, script);
            const job = pool.forJob();
            const lease = job.lease("fake", options, owner());
            if (confinement === "failed") await assert.rejects(lease, /not confined/);
            else await lease;
            const closed = await job.close().then(
              () => true,
              (error: unknown) => {
                assert.ok(error instanceof TeardownError);
                return false;
              },
            );
            events.push("closed");
            await pool.close();
            // An unconfined child can be observed exiting after teardown gave up.
            await new Promise<void>((resolve) => {
              clock.after(10, resolve);
            });
            return { events, closed, failed: pool.failed.aborted };
          });

          const timely = new Set<boolean>();
          for (const { events, closed, failed } of runs) {
            const trace = JSON.stringify({ script, events });
            const count = (e: string) => events.filter((event) => event === e).length;
            assert.equal(count("kill"), 1, trace);
            assert.equal(count("lease"), Number(confinement !== "failed"), trace);
            assert.equal(count("removing"), Number(group), trace);
            assert.equal(count("exit"), Number(processExitAfter !== "never"), trace);
            // The coordinator decides whether the process exited before it
            // starts removing the group, or before it closes if there is none.
            const cutoff = events.indexOf(group ? "removing" : "closed");
            const exitedInTime = events.slice(0, cutoff).includes("exit");
            timely.add(exitedInTime);
            const confirmed = !removalFails && (!needsExit || exitedInTime);
            assert.equal(closed, confirmed, trace);
            assert.equal(failed, !confirmed, trace);

            const reusable = !removalFails && (!needsExit || processExitAfter !== "never");
            assert.equal(count("release"), Number(reusable), trace);
            if (reusable) {
              const evidence = events.slice(0, events.indexOf("release"));
              if (group) assert.ok(evidence.includes("removed"), trace);
              if (needsExit) assert.ok(evidence.includes("exit"), trace);
            }
          }
          const expected = processExitAfter === 5000 ? [true, false] : [processExitAfter === 1];
          assert.deepEqual(timely, new Set(expected), JSON.stringify(script));
        }
      }
    });
  }

  for (const failure of ["host", "job"] as const) {
    void it(`blocks queued and future jobs after failed ${failure} cgroup removal`, async () => {
      await explore(async (clock) => {
        const { pool, events } = fixture(clock, {
          removalFails: failure === "host",
          jobRemovalFails: failure === "job",
        });
        const first = pool.forJob();
        await first.lease("fake", options, owner());
        const queued = pool.forJob();
        const waiting = queued.lease("fake", options, owner());
        await Promise.all([
          assert.rejects(waiting, TeardownError),
          assert.rejects(first.close(), TeardownError),
        ]);
        assert.ok(pool.failed.aborted);
        await queued.close();
        await assert.rejects(pool.lease("fake", options, owner()), TeardownError);
        await pool.close();
        assert.equal(events.filter((e) => e === "spawn").length, 1);
        assert.equal(events.filter((e) => e === "user").length, 1);
        return events;
      });
    });
  }
});

void describe("isolation between concurrent jobs", () => {
  for (const firstHostOnly of ["unexpected exit", "grader request"] as const) {
    void it(`retries only the job whose student host broke the protocol (${firstHostOnly})`, async () => {
      const neighbor = { ...spec, submission: "neighbor" };
      const alone = await replay(1, async (clock) => {
        const { pool } = fixture(clock, {});
        const result = await runJob(pool, neighbor, clock);
        await pool.close();
        return result;
      });
      assert.equal(alone.status, "compile_error");
      // Both hosts start their RPC and VM ids at zero. Compare the entire
      // neighboring result to its run alone, including diagnostics and timing.
      const runs = await explore(async (clock) => {
        const { pool, events } = fixture(clock, { firstHostOnly }, 2);
        const [affected, other] = await Promise.all([
          runJob(pool, spec, clock),
          runJob(pool, neighbor, clock),
        ]);
        await pool.close();
        assert.equal(pool.failed.aborted, false);
        assert.equal(affected.status, "compile_error");
        assert.ok(affected.retried);
        assert.deepEqual(affected.compile, alone.compile);
        assert.deepEqual(other, alone);
        assert.equal(events.filter((e) => e === "spawn").length, 3);
        assert.equal(events.filter((e) => e === "release").length, 3);
        return { affected, other, events };
      });
      assert.ok(runs.length > 1);
    });
  }
});
