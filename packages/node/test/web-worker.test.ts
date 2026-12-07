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

type Compile = (bytes: Uint8Array) => Promise<unknown>;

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
      // Node's worker threads that still run, by id: named so, and still
      // with the process's memory (a thread that gave it up is exiting, and
      // runs no more code; the kernel lists it for a moment longer). Not the
      // pools of threads Node and V8 start as they need them. Read at once,
      // without giving threads time to stop meanwhile.
      const workerThreads = () =>
        readdirSync("/proc/self/task").filter((task) => {
          try {
            const status = readFileSync(`/proc/self/task/${task}/status`, "utf8");
            return /^Name:\tWorkerThread$/m.test(status) && /^VmRSS:/m.test(status);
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
});
