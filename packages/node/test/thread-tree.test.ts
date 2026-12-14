import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it } from "node:test";
import { MessageChannel } from "node:worker_threads";
import * as fc from "fast-check";

import { explore, race, simulate } from "../../core/test/simulation.ts";
import { ThreadTree } from "../src/web-worker.ts";
import type { MainReply, MainRequest } from "../src/worker-scope.ts";
import { waitForWorkerStop } from "../src/worker-stop.ts";

const url = "file:///bundle/worker.mjs";
const wasm = { kind: "wasm", href: "file:///bundle/runtime.wasm", id: 7 } as const;

// Only the identity of the compiled module matters to the shim.
const compiled = { source: wasm.href };

// Deliver a request synchronously when its timer fires. A stop request and
// the eventual exit notification are separate events, as in worker_threads.
class Thread extends EventEmitter {
  readonly port = new MessageChannel().port1;
  readonly replies: MainReply[] = [];
  stops = 0;
  exited = false;

  constructor() {
    super();
    this.port.postMessage = (reply: MainReply) => {
      this.replies.push(reply);
    };
  }

  send(request: MainRequest) {
    this.port.emit("message", request);
  }

  start(id: number, script = url) {
    this.send({ kind: "start", url: script, name: "", id, link: new MessageChannel().port1 });
  }

  terminate() {
    this.stops++;
  }

  exit() {
    this.exited = true;
    this.emit("exit");
  }
}

function fixture(failingScript?: string) {
  const threads: Thread[] = [];
  const failures: string[] = [];
  const compilation = Promise.withResolvers<typeof compiled>();
  const modules: string[] = [];
  const tree = new ThreadTree(
    {
      spawn({ link, url: script }) {
        if (script === failingScript) throw new Error("cannot start thread");
        const thread = new Thread();
        threads.push(thread);
        thread.once("exit", () => link?.close());
        return { thread, port: thread.port };
      },
      compile(href) {
        modules.push(href);
        return compilation.promise;
      },
    },
    url,
    "",
    (reason) => failures.push(reason),
  );
  return { tree, root: tree.worker, threads, failures, compilation, modules };
}

void it("propagates a failed root spawn and lets the creator retry a failed nested spawn", async (t) => {
  assert.throws(() => fixture(url), /cannot start thread/);
  const script = "file:///bundle/fails.mjs";
  const { tree, root, threads, failures } = fixture(script);
  root.start(0);
  const parent = threads[1];
  assert.ok(parent);
  const { port1: link } = new MessageChannel();
  const close = t.mock.method(link, "close");
  parent.send({ kind: "start", id: 7, url: script, name: "", link });
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(parent.replies, [
    { kind: "error", id: 7, message: "Error: cannot start thread" },
  ]);
  assert.deepEqual(root.replies, []);
  assert.equal(threads.length, 2);

  parent.start(7);
  assert.equal(threads.length, 3);
  assert.deepEqual(failures, []);
  tree.terminate();
  for (const thread of threads) thread.exit();
  await tree.stopped;
});

void it("delivers a child error only to its original creator while that creator is running", async () => {
  const runs = await explore(async (clock) => {
    const { tree, root, threads, failures } = fixture();
    root.start(0);
    root.start(1);
    const [, parent, sibling] = threads;
    assert.ok(parent && sibling);
    parent.start(7);
    sibling.start(7);
    const child = threads[3];
    assert.ok(child);
    const order = await race(clock, {
      error: () => {
        child.emit("error", new Error("boot failed"));
      },
      stopParent: () => {
        root.send({ kind: "terminate", id: 0 });
      },
      stopTree: () => {
        tree.terminate();
      },
    });
    const reply = { kind: "error", id: 7, message: "boot failed" };
    assert.deepEqual(parent.replies, order[0] === "error" ? [reply] : [], order.join());
    assert.deepEqual(sibling.replies, []);
    assert.deepEqual(root.replies, []);
    assert.deepEqual(failures, []);
    for (const thread of threads) thread.exit();
    await tree.stopped;
  });
  assert.equal(runs.length, 6);
});

void it("gives the last thread five seconds to exit before stopping the host", async () => {
  for (const delay of [4999, 5000, 5001, "never"] as const) {
    const runs = await explore(async (clock) => {
      const { tree, root, threads } = fixture();
      root.start(0);
      const child = threads[1];
      assert.ok(child);
      tree.terminate();
      const exits: { at: number; code: number; message: string }[] = [];
      const timedOut = Promise.withResolvers<string>();
      const waiting = waitForWorkerStop(
        tree.stopped,
        (code, message) => {
          exits.push({ at: clock.now(), code, message });
          timedOut.resolve("timeout");
        },
        clock,
      );
      root.exit();
      if (delay === "never") {
        assert.equal(await Promise.race([waiting, timedOut.promise]), "timeout");
        assert.equal(child.exited, false);
        child.exit(); // release the simulated ports after the host would have exited
        await waiting;
      } else {
        clock.after(delay, () => {
          child.exit();
        });
        await waiting;
        assert.equal(clock.now(), delay);
      }
      assert.equal(clock.pendingTimers, 0);
      for (const exit of exits) {
        assert.equal(exit.at, 5000);
        assert.equal(exit.code, 1);
        assert.match(exit.message, /5000 ms/);
      }
      return exits.length;
    });
    if (delay === 5000)
      assert.deepEqual(
        runs.sort((a, b) => a - b),
        [0, 1],
      );
    else assert.deepEqual(runs, delay === 4999 ? [0] : [1]);
  }
});

void it("admits a nested start only before sealing and while its parent is running", async () => {
  const runs = await explore(async (clock) => {
    const { tree, root, threads, failures } = fixture();
    root.start(0);
    const child = threads[1];
    assert.ok(child);
    const order = await race(clock, {
      start: () => {
        child.start(0);
      },
      seal: () => {
        tree.seal();
      },
      stopChild: () => {
        root.send({ kind: "terminate", id: 0 });
      },
      stopTree: () => {
        tree.terminate();
      },
    });
    const trace = order.join();
    const beforeStart = order.slice(0, order.indexOf("start"));
    const refused = beforeStart.length === 1 && beforeStart[0] === "seal";
    assert.equal(threads.length, beforeStart.length === 0 ? 3 : 2, trace);
    assert.equal(failures.length, refused ? 1 : 0, trace);
    if (refused) assert.match(String(failures[0]), /after the VM booted/);
    for (const thread of threads) thread.exit();
    await tree.stopped;
    for (const thread of threads) assert.equal(thread.stops, 1, trace);
  });
  assert.equal(runs.length, 24);
});

void it("fails the whole tree once for the first invalid thread request", async () => {
  const runs = await explore(async (clock) => {
    const { tree, root, threads, failures, modules } = fixture();
    root.start(0);
    const child = threads[1];
    assert.ok(child);
    const order = await race(clock, {
      "reused a worker id": () => {
        root.start(0);
      },
      "invalid request": () => {
        child.port.emit("message", { kind: "start", id: 1 });
      },
      "asked for a worker": () => {
        child.start(1, "file:///outside.mjs");
      },
      "asked for a module": () => {
        root.send({ ...wasm, href: "file:///outside.wasm" });
      },
    });
    assert.equal(failures.length, 1);
    assert.ok(failures[0] && order[0] && failures[0].includes(order[0]), order.join());
    assert.equal(threads.length, 2);
    assert.deepEqual(modules, []);
    for (const thread of threads) {
      assert.equal(thread.stops, 1);
      thread.exit();
    }
    await tree.stopped;
  });
  assert.equal(runs.length, 24);
});

for (const result of [{ module: compiled }, { error: "failed" }]) {
  const outcome = "error" in result ? "failure" : "success";
  void it(`sends a shared compilation ${outcome} only to threads that are still running`, async () => {
    const runs = await explore(async (clock) => {
      const { tree, root, threads, compilation, modules, failures } = fixture();
      root.start(0);
      const child = threads[1];
      assert.ok(child);
      tree.seal();
      root.send(wasm);
      child.send(wasm);
      const order = await race(clock, {
        stopChild: () => {
          root.send({ kind: "terminate", id: 0 });
        },
        stopTree: () => {
          tree.terminate();
        },
        complete: () => {
          if ("error" in result) compilation.reject(result.error);
          else compilation.resolve(result.module);
        },
        request: () => {
          child.send({ ...wasm, id: 8 });
        },
      });
      const beforeStop = order.slice(
        0,
        order.findIndex((e) => e.startsWith("stop")),
      );
      const reply = { kind: "wasm", id: 7, ...result };
      const trace = order.join();
      assert.deepEqual(
        root.replies,
        order.indexOf("complete") < order.indexOf("stopTree") ? [reply] : [],
        trace,
      );
      const ids = beforeStop.includes("request") ? [7, 8] : [7];
      assert.equal(modules.length, 1 + ids.length, trace);
      assert.deepEqual(
        child.replies,
        beforeStop.includes("complete") ? ids.map((id) => ({ ...reply, id })) : [],
        trace,
      );
      assert.deepEqual(failures, []);
      child.exit();
      root.exit();
      await tree.stopped;
      for (const thread of threads) assert.equal(thread.stops, 1, trace);
    });
    assert.equal(runs.length, 24);
  });
}

void it("stops each live child on parent exit and waits for every exit in the tree", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.nat(), { minLength: 1, maxLength: 20 }),
      fc.boolean(),
      fc.integer(),
      async (choices, terminate, seed) => {
        await simulate(seed, async (clock) => {
          const { tree, threads, failures } = fixture();
          // Each creator numbers its own children from zero.
          const nextId = new Map<Thread, number>();
          const parents = choices.map((choice, index) => {
            const parent = choice % (index + 1);
            const creator = threads[parent];
            assert.ok(creator);
            const id = nextId.get(creator) ?? 0;
            nextId.set(creator, id + 1);
            creator.start(id);
            return parent;
          });
          assert.deepEqual(failures, []);
          assert.equal(threads.length, choices.length + 1);
          const remaining = tree.stopped.then(() => threads.filter((t) => !t.exited).length);
          const events: Record<string, () => void> = {};
          for (const [i, thread] of threads.entries()) {
            events[String(i)] = () => {
              thread.exit();
            };
          }
          if (terminate) {
            events["stop"] = () => {
              tree.terminate();
            };
          }
          const order = await race(clock, events);
          const trace = order.join();
          assert.equal(await remaining, 0, trace);
          // A thread gets a stop request iff it outlives its creator, the
          // root, or an explicit shutdown. Others exited on their own.
          for (const [i, thread] of threads.entries()) {
            const earlier = order.slice(0, order.indexOf(String(i)));
            const parent = parents[i - 1];
            const stopped =
              earlier.includes("stop") ||
              earlier.includes("0") ||
              (parent !== undefined && earlier.includes(String(parent)));
            assert.equal(thread.stops, stopped ? 1 : 0, trace);
          }
          assert.equal(clock.pendingTimers, 0);
        });
      },
    ),
  );
});
