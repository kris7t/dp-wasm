import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";

import { installWebWorkerGlobals, ShimWorker } from "../src/web-worker.ts";

/** `(module (func (export "answer") (result i32) i32.const 42))` */
const ANSWER_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f, 0x03,
  0x02, 0x01, 0x00, 0x07, 0x0a, 0x01, 0x06, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x00, 0x00, 0x0a,
  0x06, 0x01, 0x04, 0x00, 0x41, 0x2a, 0x0b,
]);

/** Instantiates `answer.wasm` the way Emscripten does, and posts its answer. */
const INSTANTIATE = `
const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL("answer.wasm", location.href)), {});
postMessage(instance.exports.answer());
`;

/** Starts `instantiate.mjs` in a worker of its own and passes its answer on. */
const NESTED = `
const worker = new Worker(new URL("instantiate.mjs", location.href));
worker.onmessage = (event) => postMessage(event.data);
`;

/** Starts `instantiate.mjs` when asked to, and passes its answer on. */
const ON_REQUEST = `
onmessage = () => {
  const worker = new Worker(new URL("instantiate.mjs", location.href));
  worker.onmessage = (event) => postMessage(event.data);
};
postMessage("ready");
`;

/**
 * Tries to start a worker of its own, without the permission model, then
 * through the shim, and posts how each went.
 */
const ESCAPE = `
const { Worker: NodeWorker } = await import("node:worker_threads");
let direct;
try {
  new NodeWorker("0", { eval: true, execArgv: [] }).terminate();
  direct = "started";
} catch (error) {
  direct = error.code;
}
const worker = new Worker(new URL("instantiate.mjs", location.href));
worker.onmessage = (event) => postMessage({ direct, shim: event.data });
`;

/** Fetches a file next to its directory, then starts a worker from there. */
const OUTSIDE = `
let fetched;
try {
  await fetch(new URL("../outside.mjs", location.href));
  fetched = "fetched";
} catch (error) {
  fetched = error.message;
}
postMessage(fetched);
onmessage = () => new Worker(new URL("../outside.mjs", location.href));
`;

/** Posts which of Node's APIs that reach beyond the thread it still finds. */
const HOST_APIS = `
const found = [];
const check = (name, value) => { if (value !== undefined) found.push(name); };
for (const [name, apis] of [
  ["process", ["kill", "_kill", "report"]],
  ["v8", ["setFlagsFromString"]],
  ["os", ["setPriority", "networkInterfaces", "userInfo", "hostname"]],
  ["worker_threads", ["postMessageToThread", "BroadcastChannel"]],
]) {
  const module = await import("node:" + name);
  for (const api of apis) {
    check(name + "." + api, module[api]);
    check(name + ".default." + api, module.default[api]);
    check("getBuiltinModule " + name + "." + api, process.getBuiltinModule(name)[api]);
  }
}
check("BroadcastChannel", globalThis.BroadcastChannel);
postMessage(found);
`;

type Compile = (bytes: Uint8Array) => Promise<unknown>;

/** The first `error` event of `worker`'s, within 10 s. */
function firstError(worker: ShimWorker): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("no error from the worker"));
    }, 10_000);
    worker.addEventListener("error", (event) => {
      clearTimeout(timer);
      resolve((event as Event & { message: string }).message);
    });
  });
}

/** The first message from `worker`, within 10 s. */
function firstMessage(worker: ShimWorker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("no message from the worker"));
    }, 10_000);
    worker.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    worker.onerror = (event) => {
      clearTimeout(timer);
      const { error } = event as Event & { error: unknown };
      reject(error instanceof Error ? error : new Error(String(error)));
    };
  });
}

void describe("web worker shim", () => {
  let dir: string;

  before(async () => {
    installWebWorkerGlobals();
    dir = await mkdtemp(join(tmpdir(), "dp-wasm-web-worker-"));
    await writeFile(join(dir, "answer.wasm"), ANSWER_WASM);
    await writeFile(join(dir, "instantiate.mjs"), INSTANTIATE);
    await writeFile(join(dir, "nested.mjs"), NESTED);
    await writeFile(join(dir, "on-request.mjs"), ON_REQUEST);
    await writeFile(join(dir, "escape.mjs"), ESCAPE);
    await writeFile(join(dir, "outside.mjs"), OUTSIDE);
    await writeFile(join(dir, "host-apis.mjs"), HOST_APIS);
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  void it("compiles a Wasm file once for all workers, nested ones too", async () => {
    // The tests' type libraries leave out WebAssembly.
    const wasm = (globalThis as unknown as { WebAssembly: { compile: Compile } }).WebAssembly;
    const { compile } = wasm;
    let compiled = 0;
    wasm.compile = (bytes) => {
      compiled++;
      return compile(bytes);
    };
    const workers = ["instantiate.mjs", "instantiate.mjs", "nested.mjs"].map(
      (file) => new ShimWorker(pathToFileURL(join(dir, file))),
    );
    try {
      assert.deepEqual(await Promise.all(workers.map(firstMessage)), [42, 42, 42]);
    } finally {
      for (const worker of workers) worker.terminate();
      wasm.compile = compile;
      await Promise.all(workers.map((worker) => worker.stopped));
    }
    assert.equal(compiled, 1);
  });

  void it(
    "reports a terminated worker as stopped once the workers it started have too",
    { skip: process.platform !== "linux" && "finds threads in /proc" },
    async () => {
      // Node's worker threads that still run, by id: named so, and not
      // exiting. Not the pools of threads Node and V8 start as they need
      // them. Node reports a thread's exit once joining it returned, which
      // the kernel lets happen during its exit, before it gives up the
      // process's memory: it runs no more code, but the kernel lists it a
      // moment longer, with the process's memory, so the test tells it apart
      // by the kernel's PF_EXITING flag, which is set first. Read at once,
      // without giving threads time to stop meanwhile.
      const PF_EXITING = 0x4;
      const workerThreads = () =>
        readdirSync("/proc/self/task").filter((task) => {
          try {
            const status = readFileSync(`/proc/self/task/${task}/status`, "utf8");
            const stat = readFileSync(`/proc/self/task/${task}/stat`, "utf8");
            // The fields after the name, which may hold spaces: flags is the 7th.
            const flags = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[6]);
            return /^Name:\tWorkerThread$/m.test(status) && (flags & PF_EXITING) === 0;
          } catch {
            return false; // Gone meanwhile.
          }
        });

      const before = new Set(workerThreads());
      const worker = new ShimWorker(pathToFileURL(join(dir, "nested.mjs")));
      assert.equal(await firstMessage(worker), 42);
      const started = workerThreads().filter((task) => !before.has(task));
      assert.equal(started.length, 2, "the worker and the one it started");
      worker.terminate();
      await worker.stopped;
      const running = new Set(workerThreads());
      assert.deepEqual(
        started.filter((task) => running.has(task)),
        [],
      );
    },
  );

  void it("delivers messages as events with data", async () => {
    const message = new URL(`data:text/javascript,${encodeURIComponent("postMessage([1, 'a']);")}`);
    const worker = new ShimWorker(message);
    try {
      assert.deepEqual(await firstMessage(worker), [1, "a"]);
    } finally {
      worker.terminate();
    }
  });

  void it("stops a sealed worker whose thread asks for another", async () => {
    const worker = new ShimWorker(pathToFileURL(join(dir, "on-request.mjs")));
    assert.equal(await firstMessage(worker), "ready");
    worker.seal();
    const error = firstError(worker);
    worker.postMessage("start");
    assert.match(await error, /asked for a worker .*instantiate\.mjs.* after the VM booted/);
    await worker.stopped;
  });

  void it("starts threads that can't start workers themselves under the permission model", async () => {
    const root = join(import.meta.dirname, "../../..");
    installWebWorkerGlobals({
      execArgv: [
        "--permission",
        `--allow-fs-read=${join(root, "*")}`,
        `--allow-fs-read=${join(dir, "*")}`,
      ],
    });
    const worker = new ShimWorker(pathToFileURL(join(dir, "escape.mjs")));
    try {
      assert.deepEqual(await firstMessage(worker), { direct: "ERR_ACCESS_DENIED", shim: 42 });
    } finally {
      worker.terminate();
      installWebWorkerGlobals();
      await worker.stopped;
    }
  });

  void it("lets threads load files only in their worker's directory or below", async () => {
    const worker = new ShimWorker(pathToFileURL(join(dir, "outside.mjs")));
    assert.match(String(await firstMessage(worker)), /^fetch is disabled: file:.*\/outside\.mjs$/);
    const error = firstError(worker);
    worker.postMessage("start");
    assert.match(await error, /asked for a worker that isn't in its bundle/);
    await worker.stopped;
  });

  void it("removes Node's APIs that reach beyond the thread", async () => {
    const worker = new ShimWorker(pathToFileURL(join(dir, "host-apis.mjs")));
    try {
      assert.deepEqual(await firstMessage(worker), []);
    } finally {
      worker.terminate();
    }
  });
});
