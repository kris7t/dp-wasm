import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { messagePortChannel, RpcPeer, type Clock, type GraderHost, type Vm } from "@dp-wasm/core";
import { SwiplRuntime } from "@dp-wasm/runtime-swipl";
import { explore, simulate } from "../../core/test/simulation.ts";

// Deliver the real RPC messages on microtasks so determined controls every delay.
class Port extends EventTarget {
  other?: Port;
  postMessage(data: unknown) {
    queueMicrotask(() => this.other?.dispatchEvent(new MessageEvent("message", { data })));
  }
  start() {
    /* Delivery starts immediately. */
  }
  close() {
    this.dispatchEvent(new Event("close"));
  }
}

class Channel {
  port1 = new Port();
  port2 = new Port();
  constructor() {
    this.port1.other = this.port2;
    this.port2.other = this.port1;
  }
}

const code = { fileName: "tests.pl", source: "", include: [] };
const artifact = Uint8Array.of(42);
const modules = [Uint8Array.of(10)];
const plan = [
  { name: "same", maxScore: 1 },
  { name: "same", maxScore: 2 },
];
const tick = (clock: Clock) => new Promise<void>((resolve) => clock.after(1, resolve));

async function withWorkers<T>(
  clock: Clock,
  run: (runtime: SwiplRuntime, workers: EventTarget[], stopped: Worker[]) => Promise<T>,
  options: {
    validation?: typeof plan;
    buildModules?: Uint8Array[];
    boot?: () => Promise<null>;
    failStop?: boolean;
    delayAssets?: boolean;
  } = {},
) {
  const workers: EventTarget[] = [];
  const stopped: Worker[] = [];
  const terminated: EventTarget[] = [];
  class SimulatedWorker extends EventTarget {
    constructor() {
      super();
      workers.push(this);
    }
    postMessage(port: MessagePort) {
      const peer = new RpcPeer(messagePortChannel(port), { maxIncomingRequests: 1 });
      peer.handle("boot", options.boot ?? (() => null));
      peer.handle("load", () => ({ ok: true }));
      peer.handle("recycle", () => null);
      peer.handle("call", async (input) => {
        await tick(clock);
        return input;
      });
      peer.handle("compileGrader", async () => {
        await tick(clock);
        return { ok: true, artifact, modules: options.buildModules ?? modules, tests: plan };
      });
      peer.handle("validateGrader", async (input) => {
        assert.deepEqual(input, { artifact, modules });
        await tick(clock);
        return { ok: true, tests: options.validation ?? plan };
      });
      peer.handle("runGrader", async (params) => {
        assert.ok(params && typeof params === "object" && "test" in params);
        assert.deepEqual(params, { artifact, modules, test: params.test });
        const reply = await peer.request("grader", { type: "beginTest", index: params.test });
        assert.deepEqual(reply, { ok: true, testId: String(params.test) });
        return { ok: true };
      });
    }
    terminate() {
      terminated.push(this);
    }
  }
  const runtime = new SwiplRuntime({
    clock,
    workerUrl: new URL("file:///worker.ts"),
    async loadAssets() {
      if (options.delayAssets) await tick(clock);
      return { wasm: new Uint8Array(), data: new Uint8Array(), runtime: new Uint8Array() };
    },
    async workerStopped(worker) {
      assert.ok(!stopped.includes(worker));
      await tick(clock);
      stopped.push(worker);
      if (options.failStop) throw new Error("teardown failed");
    },
  });
  const original = ["Worker", "MessageChannel"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.assign(globalThis, { Worker: SimulatedWorker, MessageChannel: Channel });
  try {
    const result = await run(runtime, workers, stopped);
    assert.equal(terminated.length, workers.length);
    for (const worker of workers) assert.ok(terminated.includes(worker));
    return result;
  } finally {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

function boot(
  runtime: SwiplRuntime,
  role: "student" | "grader" = "grader",
  adopt = (vm: Vm) => vm,
  signal = new AbortController().signal,
) {
  return runtime.boot(
    {
      role,
      memoryBytes: 64 * 1024 * 1024,
      outputBytes: 100,
      payloadBytes: 100,
      artifactBytes: 100,
    },
    { signal, adopt },
  );
}

void describe("SWI-Prolog student execution budget", () => {
  void it("charges only active calls and expires on a tied reply after reuse", async () => {
    const runs = await explore((clock) =>
      withWorkers(clock, async (runtime, workers, stopped) => {
        const vm = await boot(runtime, "student");
        const payload = Uint8Array.of(1);
        const first = { ok: true, value: payload, studentVmMs: 1 };
        assert.ok((await vm.load(artifact, 10, 2)).ok);
        assert.deepEqual(await vm.call(payload), first);
        assert.deepEqual(await vm.recycle(false, 10), {
          ok: true,
          value: { reusable: true, output: [], studentVmMs: 1 },
        });
        assert.ok((await vm.load(artifact, 10, 2)).ok);
        assert.deepEqual(await vm.call(payload), first);
        // A grader pause longer than the remaining budget is free.
        await tick(clock);
        await tick(clock);
        const last = await vm.call(payload);
        assert.ok(!last.ok);
        assert.equal(last.failure.kind, "timeout");
        assert.equal(last.studentVmMs, 2);
        const exit = await vm.exited;
        assert.equal(exit.reason, "timeout");
        assert.equal(exit.studentVmMs, 2);
        assert.deepEqual(stopped, workers);
        assert.equal(clock.pendingTimers, 0);
      }),
    );
    assert.equal(runs.length, 2);
  });
});

void describe("SWI-Prolog grader worker handoff", () => {
  void it("disposes during build-worker shutdown or immediately after verification starts", async () => {
    const runs = await explore((clock) =>
      withWorkers(clock, async (runtime, workers, stopped) => {
        const vm = await boot(runtime);
        const pending = vm.compileGrader(code, 10);
        // An already scheduled validation reply may arrive after termination.
        const drained = new Promise<void>((resolve) => clock.after(4, resolve));
        let atDispose = 0;
        clock.after(2, () => {
          atDispose = workers.length;
          vm.dispose();
        });
        assert.equal((await pending).ok, false);
        assert.equal((await vm.exited).reason, "disposed");
        assert.equal(workers.length, atDispose);
        assert.deepEqual(stopped, workers);
        await drained;
        assert.equal(clock.pendingTimers, 0);
        return atDispose;
      }),
    );
    assert.deepEqual(new Set(runs), new Set([1, 2]));
  });

  void it("shares the deadline across compilation, teardown and validation under every tie", async () => {
    for (const deadline of [2, 3, 4]) {
      const runs = await explore((clock) =>
        withWorkers(clock, async (runtime, workers, stopped) => {
          const vm = await boot(runtime);
          const pending = vm.compileGrader(code, deadline);
          const late = new Promise<void>((resolve) => {
            clock.after(3, () => {
              workers[0]?.dispatchEvent(new Event("messageerror"));
              resolve();
            });
          });
          const result = await pending;
          if (deadline <= 3) {
            assert.ok(!result.ok);
            assert.equal(result.failure.kind, "timeout");
          } else {
            assert.deepEqual(result, {
              ok: true,
              value: { ok: true, artifact, modules, tests: plan },
            });
            vm.dispose();
          }
          await late;
          assert.equal((await vm.exited).reason, deadline <= 3 ? "timeout" : "disposed");
          assert.equal(workers.length, deadline === 2 ? 1 : 2);
          assert.deepEqual(stopped, workers);
          assert.equal(clock.pendingTimers, 0);
        }),
      );
      assert.ok(runs.length > 1);
    }
  });

  void it("refuses an oversized set of QLFs before booting a verifier", async () => {
    await simulate(1, (clock) =>
      withWorkers(
        clock,
        async (runtime, workers) => {
          const vm = await boot(runtime);
          const result = await vm.compileGrader(code, 10);
          assert.ok(result.ok && !result.value.ok);
          assert.match(result.value.error, /artifact limit/);
          assert.equal(workers.length, 1);
          vm.dispose();
          await vm.exited;
          assert.equal(clock.pendingTimers, 0);
        },
        { buildModules: [new Uint8Array(50), new Uint8Array(50)] },
      ),
    );
  });

  void it("rejects reordered cases even when labels coincide", async () => {
    await simulate(1, (clock) =>
      withWorkers(
        clock,
        async (runtime) => {
          const vm = await boot(runtime);
          const result = await vm.compileGrader(code, 10);
          assert.ok(result.ok && !result.value.ok);
          assert.match(result.value.error, /plan does not match/);
          vm.dispose();
          await vm.exited;
          assert.equal(clock.pendingTimers, 0);
        },
        { validation: plan.toReversed() },
      ),
    );
  });
});

void describe("SWI-Prolog worker failures", () => {
  void it("starts no worker when cancellation wins the race with asset loading", async () => {
    const runs = await explore((clock) =>
      withWorkers(
        clock,
        async (runtime, workers, stopped) => {
          const owner = new AbortController();
          const cancelled = new Error("cancelled");
          let adopted: Vm | undefined;
          const pending = boot(
            runtime,
            "student",
            (vm) => {
              adopted = vm;
              return vm;
            },
            owner.signal,
          );
          await tick(clock);
          owner.abort(cancelled);
          adopted?.dispose();
          if (adopted) {
            assert.equal(await pending, adopted);
            assert.equal((await adopted.exited).reason, "disposed");
          } else {
            await assert.rejects(pending, cancelled);
          }
          assert.equal(workers.length, adopted ? 1 : 0);
          assert.deepEqual(stopped, workers);
          assert.equal(clock.pendingTimers, 0);
          return workers.length;
        },
        { delayAssets: true },
      ),
    );
    assert.deepEqual(new Set(runs), new Set([0, 1]));
  });

  void it("settles an adopted VM once when disposal races a failed boot", async () => {
    const runs = await explore((clock) =>
      withWorkers(
        clock,
        async (runtime, workers, stopped) => {
          let adopted: Vm | undefined;
          await assert.rejects(
            boot(runtime, "student", (vm) => {
              adopted = vm;
              clock.after(1, () => {
                vm.dispose();
              });
              return vm;
            }),
          );
          assert.ok(adopted);
          const exit = await adopted.exited;
          assert.equal(workers.length, 1);
          assert.deepEqual(stopped, workers);
          assert.equal(clock.pendingTimers, 0);
          return exit.reason;
        },
        {
          async boot() {
            await tick(clock);
            throw new Error("boot failed");
          },
        },
      ),
    );
    assert.deepEqual(new Set(runs), new Set(["disposed", "crashed"]));
  });

  void it("reports unconfirmed teardown even when the compilation deadline fires first", async () => {
    for (const deadline of [2, 10]) {
      await explore((clock) =>
        withWorkers(
          clock,
          async (runtime, workers, stopped) => {
            const vm = await boot(runtime);
            const result = await vm.compileGrader(code, deadline);
            assert.ok(!result.ok);
            const exit = await vm.exited;
            assert.equal(exit.reason, "unconfirmed");
            assert.match(exit.detail ?? "", /teardown failed/);
            assert.equal(workers.length, 1, "no verifier after failed teardown");
            assert.deepEqual(stopped, workers);
            assert.equal(clock.pendingTimers, 0);
          },
          { failStop: true },
        ),
      );
    }
  });
});

void describe("SWI-Prolog grader requests", () => {
  void it("keeps each host with its run when a late reply races termination after reuse", async () => {
    for (const deadline of [1, 5]) {
      const runs = await explore((clock) =>
        withWorkers(clock, async (runtime, workers, stopped) => {
          const vm = await boot(runtime);
          const calls: number[][] = [[], []];
          const events: string[] = [];
          function host(index: number): GraderHost {
            return {
              async beginTest(request) {
                calls[index]?.push(request.index);
                if (index === 1) {
                  await tick(clock);
                  events.push("reply");
                }
                return { ok: true, testId: String(index) };
              },
              call: () => assert.fail("unexpected call"),
              endTest: () => assert.fail("unexpected endTest"),
              rejectReply: () => assert.fail("unexpected rejectReply"),
            };
          }
          assert.deepEqual(await vm.runGrader(artifact, 0, host(0), 10, modules), {
            ok: true,
            value: { ok: true },
          });
          assert.ok((await vm.recycle(false, 10)).ok);
          const pending = vm.runGrader(artifact, 1, host(1), deadline, modules);
          clock.after(1, () => {
            events.push("disposed");
            vm.dispose();
          });
          clock.after(1, () => {
            events.push("crashed");
            workers[0]?.dispatchEvent(new Event("messageerror"));
          });
          const result = await pending;
          const exit = await vm.exited;
          assert.deepEqual(calls, [[0], [1]]);
          assert.equal(result.ok, deadline > 1 && events[0] === "reply");
          if (deadline > 1 || exit.reason !== "timeout") {
            assert.equal(
              exit.reason,
              events.find((e) => e !== "reply"),
            );
          }
          if (!result.ok) {
            assert.equal(result.failure.kind, exit.reason === "timeout" ? "timeout" : "crashed");
          }
          assert.deepEqual(stopped, workers);
          assert.equal(clock.pendingTimers, 0);
          return exit.reason;
        }),
      );
      const reasons = deadline === 1 ? ["crashed", "disposed", "timeout"] : ["crashed", "disposed"];
      assert.deepEqual(new Set(runs), new Set(reasons));
    }
  });
});
