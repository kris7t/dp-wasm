/**
 * Just enough of the Web Worker API on top of `node:worker_threads` for
 * Emscripten-built runtimes (`-sENVIRONMENT=worker`), such as Popcorn's VM
 * worker and its pthread workers.
 *
 * Only the main thread starts threads. There, {@link installWebWorkerGlobals}
 * provides `Worker` ({@link ShimWorker}) and a `fetch` that serves `file:`
 * URLs (and nothing else). Threads run `worker-scope.ts`, which emulates a
 * `DedicatedWorkerGlobalScope`. A thread's `Worker` asks the main thread to
 * start the thread for it, which it does until the {@link ShimWorker} the
 * thread descends from is sealed; threads can't start one themselves when
 * the permission model denies them (see {@link WebWorkerOptions.execArgv}).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  MessageChannel,
  MessagePort,
  Worker as NodeWorker,
} from "node:worker_threads";

import * as z from "zod";

import {
  contain,
  errorEvent,
  fileRoot,
  installWebGlobals,
  isInRoot,
  type MainReply,
  type MainRequest,
  ShimMessageEvent,
  type ThreadData,
  type Transfer,
  transferList,
} from "./worker-scope.ts";

export interface WebWorkerOptions {
  /**
   * Node options for every thread that {@link ShimWorker}s start, in place
   * of this process's. Under the permission model, `["--permission"]` gives
   * threads the files this process may read and nothing else: no workers,
   * child processes or writes. A worker's options replace the process's
   * permissions rather than narrowing them, so a thread that may start
   * workers can start one with any permissions, or none.
   */
  execArgv?: readonly string[];
}

/** A thread's {@link MainRequest}: untrusted, since threads run VMs. */
const ThreadRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("wasm"), id: z.number(), href: z.string() }),
  z.object({
    kind: z.literal("start"),
    id: z.number(),
    url: z.string(),
    name: z.string(),
    link: z.instanceof(MessagePort),
  }),
  z.object({ kind: z.literal("terminate"), id: z.number() }),
]) satisfies z.ZodType<MainRequest>;

/** The module threads run. */
const THREAD_ENTRY = join(
  import.meta.dirname,
  `worker-scope${import.meta.filename.endsWith(".ts") ? ".ts" : ".js"}`,
);

/** Compiled modules by `file:` URL. */
const wasmModules = new Map<string, Promise<WebAssembly.Module>>();

/** Options for threads ({@link installWebWorkerGlobals}). */
let threadExecArgv: readonly string[] | undefined;

/**
 * The compiled module of the `.wasm` file at `href`, compiled once per
 * process and shared by every thread in it. Compiling a runtime takes more
 * CPU than starting it: V8 compiles it in the background, and optimizes its
 * hot functions again in each new module. A shared module keeps the
 * optimized code, so each VM after the first starts with it. Compiled code is
 * immutable; each instance still gets its own memory.
 */
function compiledWasm(href: string): Promise<WebAssembly.Module> {
  let module = wasmModules.get(href);
  if (module === undefined) {
    // Rejects, rather than throws, for a URL that isn't a file's: threads ask for these.
    module = (async () => WebAssembly.compile(await readFile(fileURLToPath(href))))();
    module.catch(() => wasmModules.delete(href));
    wasmModules.set(href, module);
  }
  return module;
}

interface Thread {
  once(event: "exit", handler: () => void): void;
  on(event: "error", handler: (error: Error) => void): void;
  terminate(): void;
}

interface ThreadEnvironment<T extends Thread> {
  spawn(data: Omit<ThreadData, "main">): { thread: T; port: MessagePort };
  compile: typeof compiledWasm;
}

const nodeThreads: ThreadEnvironment<NodeWorker> = {
  spawn(data) {
    const { port1, port2 } = new MessageChannel();
    const thread = new NodeWorker(THREAD_ENTRY, {
      workerData: { ...data, main: port2 } satisfies ThreadData,
      transferList: data.link === null ? [port2] : [port2, data.link],
      ...(threadExecArgv === undefined ? {} : { execArgv: [...threadExecArgv] }),
    });
    // A running VM must not keep the process alive on its own.
    thread.unref();
    return { thread, port: port1 };
  },
  compile: compiledWasm,
};

/**
 * The threads of a {@link ShimWorker}: its own, and those started for it and
 * for them, all by the main thread. Node would stop a thread's nested
 * workers with it; these aren't nested, so the tree stops them itself.
 */
export class ThreadTree<T extends Thread> {
  readonly worker: T;
  readonly #env: ThreadEnvironment<T>;
  /** Resolves once the tree is terminated and all of its threads have stopped. */
  readonly stopped: Promise<void>;
  /** The directory whose files the tree's threads may load (see `fileRoot`). */
  readonly #root: string | null;
  readonly #threads = new Map<T, "running" | "stopping">();
  /** Reports the first refusal from a running thread. */
  readonly #fail: (reason: string) => void;
  #resolveStopped!: () => void;
  #sealed = false;

  constructor(
    env: ThreadEnvironment<T>,
    url: string,
    name: string,
    fail: (reason: string) => void,
  ) {
    this.#env = env;
    this.#root = fileRoot(url);
    this.#fail = fail;
    this.stopped = new Promise((resolve) => {
      this.#resolveStopped = resolve;
    });
    this.worker = this.#start(url, name, null);
  }

  /**
   * Starts a thread running `url`, which talks to the thread that asked for
   * it over `link`, or to the main thread over `parentPort` if `null`.
   */
  #start(url: string, name: string, link: MessagePort | null): T {
    const { thread, port } = this.#env.spawn({ url, name, link, root: this.#root });
    this.#threads.set(thread, "running");
    const started = this.#serve(thread, port);
    thread.once("exit", () => {
      port.close();
      this.#threads.delete(thread);
      // The threads it started stop with it, as nested workers would; and
      // the whole tree with the worker's own thread.
      if (link === null) {
        this.terminate();
      } else {
        for (const child of started.values()) this.#stop(child);
      }
      if (this.#threads.size === 0) this.#resolveStopped();
    });
    return thread;
  }

  /** Refuses the tree's threads any more threads: a thread that asks for one fails the tree. */
  seal(): void {
    this.#sealed = true;
  }

  terminate(): void {
    for (const thread of this.#threads.keys()) this.#stop(thread);
  }

  // A thread can have requests in flight when its creator stops it. Stop
  // serving it immediately, but keep counting it until Node reports exit.
  #stop(thread: T): void {
    if (this.#threads.get(thread) !== "running") return;
    this.#threads.set(thread, "stopping");
    thread.terminate();
  }

  #refuse(reason: string): void {
    this.terminate();
    this.#fail(reason);
  }

  /** Answers a thread's requests; returns the threads started for it, by request id. */
  #serve(thread: T, port: MessagePort): Map<number, T> {
    const started = new Map<number, T>();
    const reply = (message: MainReply) => {
      if (this.#threads.get(thread) === "running") port.postMessage(message);
    };
    port.on("message", (message: unknown) => {
      const parsed = ThreadRequest.safeParse(message);
      if (this.#threads.get(thread) !== "running") {
        if (parsed.success && parsed.data.kind === "start") parsed.data.link.close();
        return;
      }
      if (!parsed.success) {
        this.#refuse("a thread sent the main thread an invalid request");
        return;
      }
      const request = parsed.data;
      switch (request.kind) {
        case "wasm":
          if (!isInRoot(request.href, this.#root)) {
            this.#refuse(`a thread asked for a module that isn't in its bundle (${request.href})`);
            return;
          }
          this.#env.compile(request.href).then(
            (module) => {
              reply({ kind: "wasm", id: request.id, module });
            },
            (error: unknown) => {
              reply({ kind: "wasm", id: request.id, error: String(error) });
            },
          );
          return;
        case "start":
          this.#startFor(reply, started, request);
          return;
        case "terminate": {
          const child = started.get(request.id);
          if (child) this.#stop(child);
          return;
        }
      }
    });
    port.unref();
    return started;
  }

  #startFor(
    reply: (message: MainReply) => void,
    started: Map<number, T>,
    request: Extract<MainRequest, { kind: "start" }>,
  ): void {
    const { id, url, name, link } = request;
    let problem: string | null = null;
    if (this.#sealed) problem = `a thread asked for a worker (${url}) after the VM booted`;
    else if (!isInRoot(url, this.#root))
      problem = `a thread asked for a worker that isn't in its bundle (${url})`;
    else if (started.has(id)) problem = "a thread reused a worker id";
    if (problem !== null) {
      link.close();
      this.#refuse(problem);
      return;
    }
    let child: T;
    try {
      child = this.#start(url, name, link);
    } catch (error) {
      link.close();
      reply({ kind: "error", id, message: String(error) });
      return;
    }
    started.set(id, child);
    child.on("error", (error: Error) => {
      reply({ kind: "error", id, message: error.message });
    });
    child.once("exit", () => started.delete(id));
  }
}

/**
 * A Web `Worker` backed by worker threads: its own, and those it asks for,
 * which the main thread starts too. Main thread only.
 */
export class ShimWorker extends EventTarget {
  /**
   * Resolves once the worker's threads have stopped, after it was
   * terminated: its own and the ones started for it. Not part of the Web
   * API, where `terminate()` gives no sign of when that is.
   */
  readonly stopped: Promise<void>;
  readonly #tree: ThreadTree<NodeWorker>;
  onmessage: ((event: ShimMessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL, options: { name?: string } = {}) {
    super();
    if (!isMainThread) throw new Error("only the main thread starts worker threads");
    const href = new URL(url).href;
    this.#tree = new ThreadTree(nodeThreads, href, options.name ?? "", (reason) => {
      this.#error(new Error(reason));
    });
    this.stopped = this.#tree.stopped;
    this.#tree.worker.on("message", (data: unknown) => {
      const event = new ShimMessageEvent(data);
      contain(() => this.onmessage?.(event));
      contain(() => this.dispatchEvent(event));
    });
    this.#tree.worker.on("error", (error: Error) => {
      this.#error(error);
    });
  }

  /**
   * Refuses the worker's threads any more workers from now on: one that asks
   * for one stops the worker, with an `error` event. Not part of the Web API.
   */
  seal(): void {
    this.#tree.seal();
  }

  postMessage(message: unknown, transfer?: Transfer): void {
    this.#tree.worker.postMessage(message, transferList(transfer) as never);
  }

  terminate(): void {
    this.#tree.terminate();
  }

  #error(error: Error): void {
    const event = errorEvent(error);
    contain(() => this.onerror?.(event));
    contain(() => this.dispatchEvent(event));
  }
}

/**
 * Installs `Worker` and a `file:`-only `fetch`, and removes network APIs.
 * The threads of a {@link ShimWorker} may load only files in its script's
 * directory or below (its bundle): fetch them, start workers from them, and
 * have the main thread compile them.
 */
export function installWebWorkerGlobals(options: WebWorkerOptions = {}): void {
  if (!isMainThread) throw new Error("only the main thread starts worker threads");
  threadExecArgv = options.execArgv;
  (globalThis as { Worker?: unknown }).Worker = ShimWorker;
  installWebGlobals(compiledWasm);
}
