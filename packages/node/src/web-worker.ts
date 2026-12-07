/**
 * Just enough of the Web Worker API on top of `node:worker_threads` for
 * Emscripten-built runtimes (`-sENVIRONMENT=worker`), such as Popcorn's VM
 * worker and its pthread workers.
 *
 * On the main thread, {@link installWebWorkerGlobals} provides `Worker` and a
 * `fetch` that serves `file:` URLs (and nothing else). Started as a
 * worker_threads entry point, this module emulates a
 * `DedicatedWorkerGlobalScope` and then imports the real worker module.
 */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  MessageChannel,
  MessagePort,
  parentPort,
  Worker as NodeWorker,
  workerData,
} from "node:worker_threads";

const MIME_TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".json": "application/json",
};

interface ShimWorkerData {
  url: string;
  name: string;
  /** Where to ask for compiled Wasm modules: {@link compiledWasm}. */
  wasmPort: MessagePort;
}

interface WasmRequest {
  id: number;
  href: string;
}

type WasmReply = { id: number; module: WebAssembly.Module } | { id: number; error: string };

/** The `file:` URL each response of the `fetch` shim was read from. */
const fileResponses = new WeakMap<Response, string>();

/** Compiled modules by `file:` URL, on the main thread. */
const wasmModules = new Map<string, Promise<WebAssembly.Module>>();

/** This worker's channel to its parent's {@link compiledWasm}, or `null` on the main thread. */
let wasmParent: {
  port: MessagePort;
  nextId: number;
  pending: Map<number, PromiseWithResolvers<WebAssembly.Module>>;
} | null = null;

/**
 * The compiled module of the `.wasm` file at `href`, compiled once per
 * process and shared by every worker in it. Compiling a runtime takes more
 * CPU than starting it: V8 compiles it in the background, and optimizes its
 * hot functions again in each new module. A shared module keeps the
 * optimized code, so each VM after the first starts with it. Compiled code is
 * immutable; each instance still gets its own memory.
 */
function compiledWasm(href: string): Promise<WebAssembly.Module> {
  if (wasmParent !== null) {
    const id = wasmParent.nextId++;
    const request = Promise.withResolvers<WebAssembly.Module>();
    wasmParent.pending.set(id, request);
    wasmParent.port.postMessage({ id, href } satisfies WasmRequest);
    return request.promise;
  }
  let module = wasmModules.get(href);
  if (module === undefined) {
    module = readFile(fileURLToPath(href)).then((bytes) => WebAssembly.compile(bytes));
    module.catch(() => wasmModules.delete(href));
    wasmModules.set(href, module);
  }
  return module;
}

/** Answers a child worker's requests for compiled modules. */
function serveWasm(port: MessagePort): void {
  port.on("message", (request: WasmRequest) => {
    compiledWasm(request.href).then(
      (module) => {
        port.postMessage({ id: request.id, module } satisfies WasmReply);
      },
      (error: unknown) => {
        port.postMessage({ id: request.id, error: String(error) } satisfies WasmReply);
      },
    );
  });
  port.unref();
}

/** Lets the worker ask its parent, through `port`, for compiled modules. */
function useParentWasm(port: MessagePort): void {
  const parent = {
    port,
    nextId: 0,
    pending: new Map<number, PromiseWithResolvers<WebAssembly.Module>>(),
  };
  port.on("message", (reply: WasmReply) => {
    const request = parent.pending.get(reply.id);
    parent.pending.delete(reply.id);
    if ("module" in reply) request?.resolve(reply.module);
    else request?.reject(new WebAssembly.CompileError(reply.error));
  });
  port.unref();
  wasmParent = parent;
}

/**
 * Makes `WebAssembly.instantiateStreaming` and `compileStreaming` use
 * {@link compiledWasm} for responses of the `fetch` shim.
 */
function installWasmCache(): void {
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

type Transfer = Transferable[] | StructuredSerializeOptions | undefined;

function transferList(transfer: Transfer): readonly Transferable[] {
  if (transfer === undefined) return [];
  if (Array.isArray(transfer)) return transfer;
  return transfer.transfer ?? [];
}

/**
 * Runs an event handler without letting its exceptions escape: in a browser
 * they would only be reported, while in Node they would end the process and
 * every other VM in it.
 */
function contain(handler: () => unknown): void {
  try {
    handler();
  } catch (error) {
    console.error("[worker] event handler failed:", error);
  }
}

/** `self.location` inside shimmed workers; undefined on the main thread. */
function baseHref(): string | undefined {
  return (globalThis as unknown as { location?: { href: string } }).location?.href;
}

/**
 * The part of `MessageEvent` that workers use. Node's own `MessageEvent`
 * loads undici on first use, which costs every new worker thread about as
 * much CPU as starting it.
 */
class ShimMessageEvent extends Event {
  readonly data: unknown;

  constructor(data: unknown) {
    super("message");
    this.data = data;
  }
}

/** A Web `Worker` backed by a worker thread. */
export class ShimWorker extends EventTarget {
  /**
   * Resolves once the thread has stopped, after the workers it started:
   * Node stops them with it. Not part of the Web API, where `terminate()`
   * gives no sign of when that is.
   */
  readonly stopped: Promise<void>;
  readonly #worker: NodeWorker;
  onmessage: ((event: ShimMessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL, options: { name?: string } = {}) {
    super();
    const href = new URL(url, baseHref()).href;
    const wasm = new MessageChannel();
    serveWasm(wasm.port1);
    const data: ShimWorkerData = { url: href, name: options.name ?? "", wasmPort: wasm.port2 };
    this.#worker = new NodeWorker(new URL(import.meta.url), {
      workerData: data,
      transferList: [wasm.port2],
    });
    this.stopped = new Promise((resolve) => {
      this.#worker.once("exit", () => {
        wasm.port1.close();
        resolve();
      });
    });
    this.#worker.on("message", (data: unknown) => {
      const event = new ShimMessageEvent(data);
      contain(() => this.onmessage?.(event));
      contain(() => this.dispatchEvent(event));
    });
    this.#worker.on("error", (error: Error) => {
      const event = Object.assign(new Event("error"), { error, message: error.message });
      contain(() => this.onerror?.(event));
      contain(() => this.dispatchEvent(event));
    });
    // A running VM must not keep the process alive on its own.
    this.#worker.unref();
  }

  postMessage(message: unknown, transfer?: Transfer): void {
    this.#worker.postMessage(message, transferList(transfer) as never);
  }

  terminate(): void {
    void this.#worker.terminate();
  }
}

/** `fetch` for `file:` URLs; everything else is refused. */
function installFileFetch(): void {
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), baseHref());
    if (url.protocol !== "file:") throw new TypeError(`fetch is disabled: ${url.href}`);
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

/** Removes network APIs that nothing in a VM legitimately needs. */
function removeNetworkApis(): void {
  const scope = globalThis as Record<string, unknown>;
  for (const api of ["WebSocket", "EventSource", "XMLHttpRequest"])
    Reflect.deleteProperty(scope, api);
}

/** Installs `Worker` and a `file:`-only `fetch` on the main thread. */
export function installWebWorkerGlobals(): void {
  (globalThis as { Worker?: unknown }).Worker = ShimWorker;
  installFileFetch();
  installWasmCache();
  removeNetworkApis();
}

async function runAsWorker(
  data: ShimWorkerData,
  port: NonNullable<typeof parentPort>,
): Promise<void> {
  const scope = globalThis as Record<string, unknown>;
  const events = new EventTarget();
  // Only its existence matters: Emscripten checks for it to detect workers.
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  class WorkerGlobalScope {}

  scope["WorkerGlobalScope"] = WorkerGlobalScope;
  scope["self"] = globalThis;
  // Emscripten recognizes its pthread workers by name ("em-pthread").
  scope["name"] = data.name;
  scope["location"] = new URL(data.url);
  scope["Worker"] = ShimWorker;
  scope["addEventListener"] = events.addEventListener.bind(events);
  scope["removeEventListener"] = events.removeEventListener.bind(events);
  scope["dispatchEvent"] = events.dispatchEvent.bind(events);
  scope["postMessage"] = (message: unknown, transfer?: Transfer) => {
    port.postMessage(message, transferList(transfer) as never);
  };
  scope["close"] = () => process.exit(0);
  scope["onmessage"] = null;
  installFileFetch();
  useParentWasm(data.wasmPort);
  installWasmCache();
  removeNetworkApis();

  // Browsers deliver messages only after the worker script has evaluated.
  let queue: unknown[] | null = [];
  const deliver = (message: unknown) => {
    const event = new ShimMessageEvent(message);
    const handler = scope["onmessage"];
    if (typeof handler === "function") (handler as (event: ShimMessageEvent) => void)(event);
    events.dispatchEvent(event);
  };
  port.on("message", (message: unknown) => {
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

function isShimWorkerData(value: unknown): value is ShimWorkerData {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ShimWorkerData).url === "string" &&
    typeof (value as ShimWorkerData).name === "string" &&
    (value as ShimWorkerData).wasmPort instanceof MessagePort
  );
}

if (!isMainThread && parentPort !== null && isShimWorkerData(workerData)) {
  await runAsWorker(workerData, parentPort);
}
