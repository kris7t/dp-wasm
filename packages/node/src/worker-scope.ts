/**
 * The thread side of the Web Worker shim (see `web-worker.ts`): started as a
 * worker_threads entry point, it emulates a `DedicatedWorkerGlobalScope` and
 * then imports the real worker module. Also the Web APIs both sides provide.
 *
 * Every thread loads this module, so it keeps to Node's built-in modules:
 * a library would cost each thread the time to load it.
 */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  MessageChannel,
  MessagePort,
  parentPort,
  workerData,
} from "node:worker_threads";

const MIME_TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".json": "application/json",
};

/** What the main thread starts a thread with. */
export interface ThreadData {
  url: string;
  name: string;
  /** The thread's channel to the main thread: {@link MainRequest}s, {@link MainReply}s. */
  main: MessagePort;
  /** The channel to the thread's creator: `null` for one the main thread created, which uses `parentPort`. */
  link: MessagePort | null;
  /** The directory whose files the thread may load (see {@link fileRoot}). */
  root: string | null;
}

/**
 * The directory (a `file:` URL ending in `/`) whose files, and those of its
 * subdirectories, the threads of a worker started from `url` may load: that
 * of the worker's script, or none (`null`) if it isn't a file. A runtime's
 * worker script is in its bundle, with everything else it loads.
 */
export function fileRoot(url: string): string | null {
  const parsed = URL.parse(url);
  return parsed?.protocol === "file:" ? new URL(".", parsed).href : null;
}

/**
 * Whether `href` is a file in `root` or below. `URL` resolves `.` and `..`
 * segments, also percent-encoded ones, and `fileURLToPath` refuses an
 * encoded `/`.
 */
export function isInRoot(href: string, root: string | null): boolean {
  const url = URL.parse(href);
  return root !== null && url !== null && url.search === "" && url.href.startsWith(root);
}

/** From a thread to the main thread. */
export type MainRequest =
  /** The compiled module of the `.wasm` file at `href` (see `installWebGlobals`). */
  | { kind: "wasm"; id: number; href: string }
  /** Start a thread running `url`, which talks to the thread that asked over `link`. */
  | { kind: "start"; id: number; url: string; name: string; link: MessagePort }
  | { kind: "terminate"; id: number };

/** From the main thread to a thread. */
export type MainReply =
  | { kind: "wasm"; id: number; module: WebAssembly.Module }
  | { kind: "wasm"; id: number; error: string }
  /** The thread started for request `id` failed. */
  | { kind: "error"; id: number; message: string };

export type Transfer = Transferable[] | StructuredSerializeOptions | undefined;

export function transferList(transfer: Transfer): readonly Transferable[] {
  if (transfer === undefined) return [];
  if (Array.isArray(transfer)) return transfer;
  return transfer.transfer ?? [];
}

/**
 * Runs an event handler without letting its exceptions escape: in a browser
 * they would only be reported, while in Node they would end the process and
 * every other VM in it.
 */
export function contain(handler: () => unknown): void {
  try {
    handler();
  } catch (error) {
    console.error("[worker] event handler failed:", error);
  }
}

/**
 * The part of `MessageEvent` that workers use. Node's own `MessageEvent`
 * loads undici on first use, which costs every new worker thread about as
 * much CPU as starting it.
 */
export class ShimMessageEvent extends Event {
  readonly data: unknown;

  constructor(data: unknown) {
    super("message");
    this.data = data;
  }
}

/** The `error` event of a Web `Worker`. */
export function errorEvent(error: Error): Event {
  return Object.assign(new Event("error"), { error, message: error.message });
}

/** `self.location` inside shimmed workers; undefined on the main thread. */
function baseHref(): string | undefined {
  return (globalThis as unknown as { location?: { href: string } }).location?.href;
}

/** The `file:` URL each response of the `fetch` shim was read from. */
const fileResponses = new WeakMap<Response, string>();

/** `fetch` for the `file:` URLs `allowed` accepts; everything else is refused. */
function installFileFetch(allowed: (url: URL) => boolean): void {
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), baseHref());
    if (url.protocol !== "file:" || !allowed(url))
      throw new TypeError(`fetch is disabled: ${url.href}`);
    const path = fileURLToPath(url);
    try {
      const body = await readFile(path);
      const type = MIME_TYPES[extname(path)] ?? "application/octet-stream";
      const response = new Response(body, { status: 200, headers: { "Content-Type": type } });
      fileResponses.set(response, url.href);
      return response;
    } catch {
      return new Response(null, { status: 404 });
    }
  };
}

/**
 * Makes `WebAssembly.instantiateStreaming` and `compileStreaming` use
 * `compiledWasm` for responses of the `fetch` shim.
 */
function installWasmCache(compiledWasm: (href: string) => Promise<WebAssembly.Module>): void {
  const { instantiateStreaming, compileStreaming } = WebAssembly;
  const fileHref = async (source: Response | PromiseLike<Response>) => {
    const response = await source;
    return { response, href: fileResponses.get(response) };
  };
  WebAssembly.compileStreaming = async (source) => {
    const { response, href } = await fileHref(source);
    return href === undefined ? compileStreaming(response) : compiledWasm(href);
  };
  WebAssembly.instantiateStreaming = async (source, imports) => {
    const { response, href } = await fileHref(source);
    if (href === undefined) return instantiateStreaming(response, imports);
    const module = await compiledWasm(href);
    return { module, instance: await WebAssembly.instantiate(module, imports) };
  };
}

/** Removes network APIs that nothing in a VM legitimately needs. */
function removeNetworkApis(): void {
  const scope = globalThis as Record<string, unknown>;
  for (const api of ["WebSocket", "EventSource", "XMLHttpRequest"])
    Reflect.deleteProperty(scope, api);
}

/**
 * Installs a `fetch` for files only, in `root` or below unless it is
 * `undefined`, whose `.wasm` files `WebAssembly`'s streaming functions get
 * from `compiledWasm`, and removes network APIs.
 */
export function installWebGlobals(
  compiledWasm: (href: string) => Promise<WebAssembly.Module>,
  root?: string | null,
): void {
  installFileFetch((url) => root === undefined || isInRoot(url.href, root));
  installWasmCache(compiledWasm);
  removeNetworkApis();
}

/**
 * Node's APIs that reach beyond a thread, which the permission model allows,
 * by built-in module (`process` is the `process` object). A VM's threads get
 * none of them, nor does anything they could start get them back: they may
 * start no workers or processes.
 */
const HOST_APIS: Readonly<Record<string, readonly string[]>> = {
  // `kill` signals any process of the same user: SIGUSR1 starts the
  // inspector of a Node process without the permission model. The report
  // shows the process's environment, command line and network interfaces.
  process: ["kill", "_kill", "report"],
  // V8's flags apply to the whole process: `--allow-natives-syntax` would
  // give every thread V8's internal functions, which aren't memory-safe,
  // through a `data:` import, which compiles code despite
  // `--disallow-code-generation-from-strings`.
  v8: ["setFlagsFromString"],
  // `setPriority` renices any process of the same user; the rest tell about
  // the host, and a submission's output reaches the student.
  os: ["setPriority", "networkInterfaces", "userInfo", "hostname"],
  // Messages to any thread of the process, the main thread included.
  worker_threads: ["postMessageToThread", "BroadcastChannel"],
};

/** Removes {@link HOST_APIS}, or throws if one stays. */
function removeHostApis(): void {
  for (const [name, apis] of Object.entries(HOST_APIS)) {
    const module = process.getBuiltinModule(`node:${name}`) as Record<string, unknown>;
    for (const api of apis) {
      if (!Reflect.deleteProperty(module, api) || api in module) {
        throw new Error(`can't remove node:${name}'s ${api}`);
      }
    }
  }
  if (!Reflect.deleteProperty(globalThis, "BroadcastChannel")) {
    throw new Error("can't remove BroadcastChannel");
  }
  // ES module imports of built-in modules see the removals only after this.
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}

/** This thread's channel to the main thread. */
interface MainThread {
  port: MessagePort;
  nextId: number;
  wasm: Map<number, PromiseWithResolvers<WebAssembly.Module>>;
  workers: Map<number, ThreadWorker>;
}

/** `Worker` in threads: asks the main thread to start the thread, and talks to it over a port. */
class ThreadWorker extends EventTarget {
  onmessage: ((event: ShimMessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly #main: MainThread;
  readonly #id: number;
  readonly #port: MessagePort;

  constructor(main: MainThread, url: string | URL, options: { name?: string } = {}) {
    super();
    const link = new MessageChannel();
    this.#main = main;
    this.#id = main.nextId++;
    this.#port = link.port1;
    main.workers.set(this.#id, this);
    const request: MainRequest = {
      kind: "start",
      id: this.#id,
      url: new URL(url, baseHref()).href,
      name: options.name ?? "",
      link: link.port2,
    };
    // Messages posted before the thread starts wait in the port.
    main.port.postMessage(request, [link.port2]);
    this.#port.on("message", (data: unknown) => {
      const event = new ShimMessageEvent(data);
      contain(() => this.onmessage?.(event));
      contain(() => this.dispatchEvent(event));
    });
    // A running thread must not keep the one that asked for it alive on its own.
    this.#port.unref();
  }

  postMessage(message: unknown, transfer?: Transfer): void {
    this.#port.postMessage(message, transferList(transfer) as never);
  }

  terminate(): void {
    if (this.#main.workers.delete(this.#id)) {
      this.#main.port.postMessage({ kind: "terminate", id: this.#id } satisfies MainRequest);
    }
    this.#port.close();
  }

  /** The thread failed, or couldn't be started. */
  fail(message: string): void {
    const event = errorEvent(new Error(message));
    contain(() => this.onerror?.(event));
    contain(() => this.dispatchEvent(event));
  }
}

/** Connects this thread to the main thread through `port`. */
function connectMain(port: MessagePort): MainThread {
  const main: MainThread = { port, nextId: 0, wasm: new Map(), workers: new Map() };
  port.on("message", (reply: MainReply) => {
    if (reply.kind === "error") {
      main.workers.get(reply.id)?.fail(reply.message);
      return;
    }
    const request = main.wasm.get(reply.id);
    main.wasm.delete(reply.id);
    if ("module" in reply) request?.resolve(reply.module);
    else request?.reject(new WebAssembly.CompileError(reply.error));
  });
  port.unref();
  return main;
}

/** Asks the main thread for the compiled module of the `.wasm` file at `href`. */
function requestWasm(main: MainThread, href: string): Promise<WebAssembly.Module> {
  const id = main.nextId++;
  const request = Promise.withResolvers<WebAssembly.Module>();
  main.wasm.set(id, request);
  main.port.postMessage({ kind: "wasm", id, href } satisfies MainRequest);
  return request.promise;
}

async function runAsWorker(data: ThreadData, creator: MessagePort): Promise<void> {
  removeHostApis();
  const scope = globalThis as Record<string, unknown>;
  const events = new EventTarget();
  const main = connectMain(data.main);
  // Only its existence matters: Emscripten checks for it to detect workers.
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  class WorkerGlobalScope {}

  scope["WorkerGlobalScope"] = WorkerGlobalScope;
  scope["self"] = globalThis;
  // Emscripten recognizes its pthread workers by name ("em-pthread").
  scope["name"] = data.name;
  scope["location"] = new URL(data.url);
  scope["Worker"] = class Worker extends ThreadWorker {
    constructor(url: string | URL, options?: { name?: string }) {
      super(main, url, options);
    }
  };
  scope["addEventListener"] = events.addEventListener.bind(events);
  scope["removeEventListener"] = events.removeEventListener.bind(events);
  scope["dispatchEvent"] = events.dispatchEvent.bind(events);
  scope["postMessage"] = (message: unknown, transfer?: Transfer) => {
    creator.postMessage(message, transferList(transfer) as never);
  };
  scope["close"] = () => process.exit(0);
  scope["onmessage"] = null;
  installWebGlobals((href) => requestWasm(main, href), data.root);

  // Browsers deliver messages only after the worker script has evaluated.
  let queue: unknown[] | null = [];
  const deliver = (message: unknown) => {
    const event = new ShimMessageEvent(message);
    const handler = scope["onmessage"];
    if (typeof handler === "function") (handler as (event: ShimMessageEvent) => void)(event);
    events.dispatchEvent(event);
  };
  creator.on("message", (message: unknown) => {
    if (queue === null) deliver(message);
    else queue.push(message);
  });
  process.on("unhandledRejection", (reason) => {
    const handler = scope["onunhandledrejection"];
    if (typeof handler === "function")
      (handler as (event: { reason: unknown }) => void)({ reason });
    else throw reason;
  });

  await import(data.url);
  const pending = queue;
  queue = null;
  for (const message of pending) deliver(message);
}

function isThreadData(value: unknown): value is ThreadData {
  if (typeof value !== "object" || value === null) return false;
  const data = value as ThreadData;
  return (
    typeof data.url === "string" &&
    typeof data.name === "string" &&
    data.main instanceof MessagePort &&
    (data.link === null || data.link instanceof MessagePort) &&
    (data.root === null || typeof data.root === "string")
  );
}

if (!isMainThread && parentPort !== null && isThreadData(workerData)) {
  await runAsWorker(workerData, workerData.link ?? parentPort);
}
