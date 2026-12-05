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
import { isMainThread, parentPort, Worker as NodeWorker, workerData } from "node:worker_threads";

const MIME_TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".json": "application/json",
};

interface ShimWorkerData {
  url: string;
  name: string;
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

/** A Web `Worker` backed by a worker thread. */
export class ShimWorker extends EventTarget {
  readonly #worker: NodeWorker;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL, options: { name?: string } = {}) {
    super();
    const href = new URL(url, baseHref()).href;
    const data: ShimWorkerData = { url: href, name: options.name ?? "" };
    this.#worker = new NodeWorker(new URL(import.meta.url), { workerData: data });
    this.#worker.on("message", (data: unknown) => {
      const event = new MessageEvent("message", { data });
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
      return new Response(body, { status: 200, headers: { "Content-Type": type } });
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
  removeNetworkApis();

  // Browsers deliver messages only after the worker script has evaluated.
  let queue: unknown[] | null = [];
  const deliver = (message: unknown) => {
    const event = new MessageEvent("message", { data: message });
    const handler = scope["onmessage"];
    if (typeof handler === "function") (handler as (event: MessageEvent) => void)(event);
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
    typeof (value as ShimWorkerData).name === "string"
  );
}

if (!isMainThread && parentPort !== null && isShimWorkerData(workerData)) {
  await runAsWorker(workerData, parentPort);
}
