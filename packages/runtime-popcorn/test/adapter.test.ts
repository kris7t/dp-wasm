import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import * as fc from "fast-check";

import type { Clock, GraderHost, Vm, VmOwner } from "@dp-wasm/core";

import { explore } from "../../core/test/simulation.ts";
import { PopcornRuntime } from "../src/adapter.ts";
import type { PopcornInstance } from "../src/popcorn-api.ts";

const MiB = 1024 * 1024;

/** Owns a VM booted directly: takes it on as it is, and records it. */
function owner() {
  const adopted: Vm[] = [];
  const own: VmOwner = {
    signal: new AbortController().signal,
    adopt: (vm) => {
      adopted.push(vm);
      return vm;
    },
  };
  return { own, adopted };
}

void describe("PopcornRuntime", () => {
  // No bundle there: memory is checked before it is loaded.
  const runtime = new PopcornRuntime({ bundleUrl: new URL("file:///nonexistent/") });
  const boot = (memoryBytes: number) =>
    runtime.boot(
      {
        role: "student",
        memoryBytes,
        outputBytes: 1,
        payloadBytes: 1,
        artifactBytes: 1,
      },
      owner().own,
    );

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

  const options = {
    role: "student",
    memoryBytes: 64 * MiB,
    outputBytes: 1,
    payloadBytes: 1,
    artifactBytes: 1,
  } as const;

  /** A bundle whose Popcorn boots as `boot` (a method body) does. */
  const fakeBundle = async (t: TestContext, boot: string): Promise<URL> => {
    const dir = await mkdtemp(join(tmpdir(), "popcorn-"));
    t.after(() => rm(dir, { recursive: true }));
    await writeFile(
      join(dir, "index.mjs"),
      `export class Popcorn {
        vmWorker = new EventTarget();
        onWorkerMessage = () => undefined;
        boot() { ${boot} }
        deinit() {}
      }`,
    );
    return pathToFileURL(`${dir}/`);
  };

  void it("ends a VM that failed to boot once its worker has stopped", async (t) => {
    const stopped = Promise.withResolvers<undefined>();
    const failing = new PopcornRuntime({
      bundleUrl: await fakeBundle(t, `return Promise.reject(new Error("no boot"));`),
      workerStopped: () => stopped.promise,
    });
    const { own, adopted } = owner();
    await assert.rejects(failing.boot(options, own), { message: "no boot" });
    let ended = false;
    void adopted[0]?.exited.then(() => (ended = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ended, false);
    stopped.resolve(undefined);
    assert.equal((await adopted[0]?.exited)?.reason, "crashed");
  });

  void it("stops the VM's worker if it can't be told the VM booted", async (t) => {
    let stops = 0;
    const failing = new PopcornRuntime({
      bundleUrl: await fakeBundle(t, `return Promise.resolve(this);`),
      workerBooted: () => {
        throw new Error("not told");
      },
      workerStopped: () => {
        stops++;
        return Promise.resolve();
      },
    });
    const { own, adopted } = owner();
    await assert.rejects(failing.boot(options, own), { message: "not told" });
    await adopted[0]?.exited;
    assert.equal(stops, 1);
  });

  void it("disposes of a VM its owner refused, leaving nothing unhandled", async (t) => {
    // A boot that fails when the VM is stopped, as Popcorn's does.
    const refused = new PopcornRuntime({
      bundleUrl: await fakeBundle(
        t,
        `return new Promise((_, reject) => setTimeout(() => reject(new Error("VM exited")), 10));`,
      ),
    });
    const own = {
      signal: new AbortController().signal,
      adopt: () => {
        throw new Error("refused");
      },
    };
    await assert.rejects(refused.boot(options, own), { message: "refused" });
    // An unhandled rejection meanwhile fails the test.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  void it("ends a VM whose worker may not have stopped unconfirmed", async (t) => {
    for (const workerStopped of [
      () => Promise.reject(new Error("still running")),
      () => {
        throw new Error("still running");
      },
    ]) {
      const failing = new PopcornRuntime({
        bundleUrl: await fakeBundle(t, `return Promise.reject(new Error("no boot"));`),
        workerStopped,
      });
      const { own, adopted } = owner();
      await assert.rejects(failing.boot(options, own), { message: "no boot" });
      const exit = await adopted[0]?.exited;
      assert.equal(exit?.reason, "unconfirmed");
      assert.match(exit.detail ?? "", /still running/);
    }
  });

  /**
   * A bundle whose Popcorn records the worker's messages it handles, and
   * those that reach a listener it adds while booting, as Popcorn does. It
   * reports an `otp:error` as Popcorn does, and fails on an `otp:message`
   * of "fail".
   */
  const recordingBundle = async (t: TestContext) => {
    const dir = await mkdtemp(join(tmpdir(), "popcorn-"));
    t.after(() => rm(dir, { recursive: true }));
    await writeFile(
      join(dir, "index.mjs"),
      `export const instances = [];
      export class Popcorn {
        vmWorker = new EventTarget();
        handled = [];
        bootListener = [];
        onWorkerMessage = (event) => {
          this.handled.push(event.data.type);
          if (event.data.type === "otp:error") this.opts.onError(event.data.payload);
          if (event.data.payload === "fail") throw new Error("x".repeat(5000));
        };
        constructor(opts) {
          this.opts = opts;
          instances.push(this);
          this.vmWorker.addEventListener("message", this.onWorkerMessage);
        }
        boot() {
          this.vmWorker.addEventListener("message", (event) => this.bootListener.push(event.data?.type));
          if (!globalThis.pendingBoot) return Promise.resolve(this);
          // As Popcorn's: pending until it ends, or until the VM stops.
          return new Promise((_, reject) => (this.failBoot = reject));
        }
        deinit() {
          this.failBoot?.(new Error("VM exited"));
        }
        onEvent(handler) {
          this.handler = handler;
          return () => { this.handler = undefined; };
        }
        tryCall(_server, [operation]) {
          if (operation === "reset") return Promise.resolve({ ok: true, data: { ok: true } });
          // A call Popcorn never ends, as one whose reply it failed on.
          return new Promise(() => undefined);
        }
      }`,
    );
    const bundleUrl = pathToFileURL(`${dir}/`);
    const { instances } = (await import(new URL("index.mjs", bundleUrl).href)) as {
      instances: (Pick<PopcornInstance, "tryCall" | "trySend"> & {
        vmWorker: EventTarget;
        handled: unknown[];
        bootListener: unknown[];
        handler?: (event: unknown) => void;
      })[];
    };
    const runtime = new PopcornRuntime({ bundleUrl });
    /** Boots a VM, and has its worker send `data`. */
    const send = async (data: unknown) => {
      const vm = await runtime.boot(options, owner().own);
      const popcorn = instances.at(-1);
      assert.ok(popcorn !== undefined);
      popcorn.vmWorker.dispatchEvent(new MessageEvent("message", { data }));
      return { vm, popcorn };
    };
    return { runtime, instances, send };
  };

  const unused = () => assert.fail("unexpected grader request");
  const echo: GraderHost = {
    beginTest: unused,
    endTest: unused,
    rejectReply: unused,
    call: ({ payload }) => Promise.resolve({ outcome: "ok", payload }),
  };
  const success = { ok: true, data: { ok: true } } as const;
  const tick = (clock: Clock) =>
    new Promise<void>((resolve) => {
      clock.after(1, resolve);
    });

  void it("sends a grader reply only during the run that requested it", async (t) => {
    const { runtime, instances } = await recordingBundle(t);
    const runs = await explore(async (clock) => {
      const vm = await runtime.boot({ ...options, role: "grader" }, owner().own);
      const popcorn = instances.at(-1);
      assert.ok(popcorn);
      const order: string[] = [];
      const sent: unknown[] = [];
      popcorn.trySend = (target, reply) => {
        sent.push({ target, reply });
        return Promise.resolve({ ok: true, data: null });
      };
      const host: GraderHost = {
        ...echo,
        async call({ payload }) {
          await tick(clock);
          order.push(String(payload[0]));
          return { outcome: "ok", payload };
        },
      };
      const request = (testId: string, id: number, payload: string) => {
        assert.ok(popcorn.handler);
        popcorn.handler({ type: "call", id, reply_to: { pid: id }, test_id: testId, payload });
      };
      const original = popcorn.tryCall.bind(popcorn);
      popcorn.tryCall = async () => {
        await tick(clock);
        order.push("finish");
        return success;
      };
      const first = vm.runGrader(new Uint8Array(), 0, host, 1000);
      request("first", 1, "AQ==");
      request("first", 2, "Ag==");
      assert.ok((await first).ok);
      assert.equal(popcorn.handler, undefined);
      popcorn.tryCall = original;
      assert.ok((await vm.recycle(true, 1000)).ok);

      // Reuse both the reply address and the request id.
      popcorn.tryCall = () => tick(clock).then(() => success);
      const second = vm.runGrader(new Uint8Array(), 1, echo, 1000);
      request("next", 1, "Aw==");
      assert.ok((await second).ok);
      vm.dispose();
      await vm.exited;
      const reply = (id: number, payload: string) => ({
        target: { pid: id },
        reply: { id, outcome: "ok", payload },
      });
      const expected = order
        .slice(0, order.indexOf("finish"))
        .map((event) => (event === "1" ? reply(1, "AQ==") : reply(2, "Ag==")));
      // The next run sends its own reply immediately after the first ends.
      assert.deepEqual(sent, [...expected, reply(1, "Aw==")], order.join());
      return order.join();
    });
    assert.equal(new Set(runs).size, 6);
  });

  void it("attributes a failed send only to its own run", async (t) => {
    const { runtime, instances } = await recordingBundle(t);
    for (const failure of ["refused", "rejected"] as const) {
      const runs = await explore(async (clock) => {
        const vm = await runtime.boot({ ...options, role: "grader" }, owner().own);
        const popcorn = instances.at(-1);
        assert.ok(popcorn);
        const order: string[] = [];
        popcorn.trySend = async () => {
          await tick(clock);
          order.push("failed");
          if (failure === "rejected") throw new Error(failure);
          return { ok: false, error: { message: failure } };
        };
        const finished = tick(clock).then(() => {
          order.push("finished");
          return success;
        });
        popcorn.tryCall = () => finished;
        const first = vm.runGrader(new Uint8Array(), 0, echo, 1000);
        assert.ok(popcorn.handler);
        popcorn.handler({ type: "call", id: 1, reply_to: {}, test_id: "first", payload: "AQ==" });
        const result = await first;
        if (order[0] === "failed") {
          assert.ok(!result.ok);
          assert.equal(result.failure.kind, "crashed");
          assert.match(result.failure.detail ?? "", new RegExp(failure));
        } else {
          assert.ok(result.ok);
          popcorn.tryCall = () => tick(clock).then(() => success);
          const next = await vm.runGrader(new Uint8Array(), 1, echo, 1000);
          assert.ok(next.ok);
          vm.dispose();
        }
        assert.equal((await vm.exited).reason, result.ok ? "disposed" : "crashed");
        await finished;
        assert.equal(clock.pendingTimers, 0);
        return order[0];
      });
      assert.deepEqual(runs.sort(), ["failed", "finished"]);
    }
  });

  void it("forwards only the valid prefix of worker messages across boot, reset and shutdown", async (t) => {
    const { runtime, instances } = await recordingBundle(t);
    const messages = fc.array(
      fc.constantFrom(
        { type: "otp:message", payload: 1 },
        { type: "otp:stdout", payload: new Uint8Array([65]) },
        { type: "popcorn:send-end", payload: { id: "a", result: { ok: true } } },
      ),
      { minLength: 1, maxLength: 5 },
    );
    const invalid = fc.constantFrom(
      { type: "otp:run_js", payload: {} },
      { type: "otp:stderr", payload: 1 },
      { type: "popcorn:send-end", payload: { id: "a" } },
    );
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(messages, messages, messages, messages),
        fc.integer({ min: 0, max: 3 }),
        invalid,
        async (phases, fault, bad) => {
          // The fourth phase starts after disposal, so even the bad message is ignored.
          const send = (phase: number) => {
            const popcorn = instances.at(-1);
            assert.ok(popcorn);
            const events = phases[phase];
            assert.ok(events);
            for (const data of events)
              popcorn.vmWorker.dispatchEvent(new MessageEvent("message", { data }));
            if (phase === fault)
              popcorn.vmWorker.dispatchEvent(new MessageEvent("message", { data: bad }));
          };
          const { own, adopted } = owner();
          const booting = runtime.boot(options, {
            ...own,
            adopt(vm) {
              send(0);
              return own.adopt(vm);
            },
          });
          if (fault === 0) await assert.rejects(booting);
          else await booting;
          const [vm] = adopted;
          assert.ok(vm);
          send(1);
          const resetting = vm.recycle(true, 1000);
          send(2);
          assert.equal((await resetting).ok, fault === 3);
          vm.dispose();
          send(3);
          assert.equal((await vm.exited).reason, fault === 3 ? "disposed" : "crashed");
          const expected = phases
            .slice(0, Math.min(3, fault + 1))
            .flat()
            .map((event) => event.type);
          const popcorn = instances.at(-1);
          assert.ok(popcorn);
          assert.deepEqual(popcorn.handled, expected);
          assert.deepEqual(popcorn.bootListener, expected);
        },
      ),
    );
  });

  void it("stops a VM whose worker sends a malformed or refused message, passing it on to no one", async (t) => {
    const { send } = await recordingBundle(t);
    for (const [data, detail] of [
      [{ type: "otp:stdout", payload: "not bytes" }, "the VM sent a malformed otp:stdout"],
      [
        { type: "otp:error", payload: { kind: "bogus", data: 1 } },
        "the VM sent a malformed otp:error",
      ],
      [
        { type: "popcorn:send-end", payload: { id: 1 } },
        "the VM sent a malformed popcorn:send-end",
      ],
      [{ type: "otp:run_js", payload: {} }, "the VM sent otp:run_js, which the sandbox refuses"],
      [42, "the VM sent a malformed message"],
    ] as const) {
      const { vm, popcorn } = await send(data);
      const exit = await vm.exited;
      assert.deepEqual([exit.reason, exit.detail], ["crashed", detail]);
      assert.deepEqual([popcorn.handled, popcorn.bootListener], [[], []]);
    }
  });

  void it("passes the messages it accepts on to Popcorn", async (t) => {
    const { send } = await recordingBundle(t);
    const { vm, popcorn } = await send({ type: "otp:message", payload: { a: 1 } });
    assert.deepEqual([popcorn.handled, popcorn.bootListener], [["otp:message"], ["otp:message"]]);
    vm.dispose();
    assert.equal((await vm.exited).reason, "disposed");
  });

  void it("bounds what the VM sends in its exit's detail", async (t) => {
    const { send } = await recordingBundle(t);
    const long = "y".repeat(10_000);
    for (const [data, detail] of [
      [{ type: long, payload: {} }, /^the VM sent y+\n… \(truncated\), which the sandbox refuses$/],
      [
        { type: "otp:message", payload: "fail" },
        /^Popcorn failed on the VM's otp:message: x+\n… \(truncated\)$/,
      ],
      [
        { type: "otp:error", payload: { kind: "error", data: long } },
        /^error: y+\n… \(truncated\)$/,
      ],
      [{ type: "otp:error", payload: { kind: "exit", data: 3 } }, /^exit: 3$/],
      [{ type: "otp:error", payload: { kind: "abort", data: 1n } }, /^abort: \(a bigint\)$/],
      [{ type: "otp:error", payload: { kind: "exit", data: [1, 2] } }, /^exit: \(an array\)$/],
      // Only known fields, one level deep, of however large an object.
      [
        {
          type: "otp:error",
          payload: {
            kind: "error",
            data: { huge: new Array(100_000).fill(long), data: { a: 1 }, url: long, message: "no" },
          },
        },
        /^error: \{message: no, url: y+\n… \(truncated\), data: \(an object\)\}$/,
      ],
    ] as const) {
      const { vm } = await send(data);
      const exit = await vm.exited;
      assert.equal(exit.reason, "crashed");
      assert.match(exit.detail ?? "", detail);
      assert.ok((exit.detail ?? "").length <= 1100, `${String(exit.detail?.length)} characters`);
    }
  });

  void it("fails a boot that the VM reports failed, passing the report on to no one", async (t) => {
    const { runtime, instances } = await recordingBundle(t);
    const global = globalThis as { pendingBoot?: boolean };
    global.pendingBoot = true;
    t.after(() => delete global.pendingBoot);
    const { own, adopted } = owner();
    const booting = runtime.boot(options, own);
    void booting.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const popcorn = instances.at(-1);
    assert.ok(popcorn !== undefined);
    const payload = { t: "vm:exited", data: { reason: "exit", data: "x".repeat(5000) } };
    popcorn.vmWorker.dispatchEvent(
      new MessageEvent("message", { data: { type: "popcorn:boot-fail", payload } }),
    );
    // Its caller learns the cause too, not Popcorn's "VM exited".
    const cause = /^boot failed: vm:exited: \{reason: exit, data: x+\n… \(truncated\)\}$/;
    await assert.rejects(booting, { message: cause });
    const exit = await adopted[0]?.exited;
    assert.equal(exit?.reason, "crashed");
    assert.match(exit.detail ?? "", cause);
    assert.ok((exit.detail ?? "").length <= 1100);
    assert.deepEqual([popcorn.handled, popcorn.bootListener], [[], []]);
  });

  void it("ends an operation in progress when the VM stops, also one Popcorn leaves pending", async (t) => {
    const { send } = await recordingBundle(t);
    const { vm, popcorn } = await send({ type: "otp:message", payload: { a: 1 } });
    const compiling = vm.compile("defmodule A do end", "a.ex", 60_000);
    popcorn.vmWorker.dispatchEvent(
      new MessageEvent("message", { data: { type: "otp:message", payload: "fail" } }),
    );
    const detail = /^Popcorn failed on the VM's otp:message: x+/;
    const outcome = await compiling;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure.kind, "crashed");
    assert.match(outcome.failure.detail ?? "", detail);
    const exit = await vm.exited;
    assert.equal(exit.reason, "crashed");
    assert.match(exit.detail ?? "", detail);
  });
});
