import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { messagePortChannel, RpcPeer, type Clock } from "@dp-wasm/core";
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
const plan = [
  { name: "same", maxScore: 1 },
  { name: "same", maxScore: 2 },
];
const tick = (clock: Clock) => new Promise<void>((resolve) => clock.after(1, resolve));

async function withWorkers<T>(
  clock: Clock,
  run: (runtime: SwiplRuntime, workers: EventTarget[], stopped: Worker[]) => Promise<T>,
  validation = plan,
) {
  const workers: EventTarget[] = [];
  const stopped: Worker[] = [];
  class SimulatedWorker extends EventTarget {
    postMessage(port: MessagePort) {
      workers.push(this);
      const peer = new RpcPeer(messagePortChannel(port), { maxIncomingRequests: 1 });
      peer.handle("boot", () => null);
      peer.handle("load", () => ({ ok: true }));
      peer.handle("recycle", () => null);
      peer.handle("call", async (input) => {
        await tick(clock);
        return input;
      });
      peer.handle("compileGrader", async () => {
        await tick(clock);
        return { ok: true, artifact, tests: plan };
      });
      peer.handle("validateGrader", async (input) => {
        assert.deepEqual(input, artifact);
        await tick(clock);
        return { ok: true, tests: validation };
      });
    }
    terminate() {
      /* workerStopped models the asynchronous termination. */
    }
  }
  const runtime = new SwiplRuntime({
    clock,
    workerUrl: new URL("file:///worker.ts"),
    loadAssets: () =>
      Promise.resolve({ wasm: new Uint8Array(), data: new Uint8Array(), library: [] }),
    async workerStopped(worker) {
      assert.ok(!stopped.includes(worker));
      await tick(clock);
      stopped.push(worker);
    },
  });
  const original = ["Worker", "MessageChannel"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.assign(globalThis, { Worker: SimulatedWorker, MessageChannel: Channel });
  try {
    return await run(runtime, workers, stopped);
  } finally {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

function boot(runtime: SwiplRuntime, role: "student" | "grader" = "grader") {
  return runtime.boot(
    {
      role,
      memoryBytes: 64 * 1024 * 1024,
      outputBytes: 100,
      payloadBytes: 100,
      artifactBytes: 100,
    },
    { signal: new AbortController().signal, adopt: (vm) => vm },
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
            assert.deepEqual(result, { ok: true, value: { ok: true, artifact, tests: plan } });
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
        plan.toReversed(),
      ),
    );
  });
});
