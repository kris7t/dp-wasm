/**
 * The sandboxes' runtime: what runs first in every frame and worker the
 * runner starts, so that none of them makes a request.
 *
 * The page fetches every file the sandboxes need, from its own origin, and
 * hands them down as `Blob`s under fixed virtual URLs (`https://dp-wasm.invalid/…`).
 * Each frame is a `srcdoc` document under a CSP that allows no requests:
 * scripts only from `blob:` URLs and this runtime's inline bootstrap, Wasm,
 * and workers from `blob:` URLs. Its frames and workers inherit the policy.
 * The runtime replaces `fetch`, which serves only the files given, and
 * `Worker`, which runs a module of them in a classic worker from a `blob:`
 * URL (Chromium refuses module workers from one in an opaque origin) that
 * starts with this runtime and gets the files in its first message. Modules
 * are imported from `blob:` URLs, with `import.meta.url` set to their
 * virtual URL and their relative static imports replaced by the `blob:`
 * URLs of those modules, so that the runtimes' relative URLs (Popcorn's worker,
 * `otp/`, Emscripten's pthreads and `beam.wasm`) resolve to files given.
 *
 * Plain JavaScript in a string: build tools would rewrite its dynamic
 * `import()`, and helpers they add wouldn't exist where it runs.
 */

/** Where the sandboxes find the files they are given. */
export const SANDBOX_ORIGIN = "https://dp-wasm.invalid";

/** The virtual URL of a file the sandboxes are given, by its path. */
export function sandboxUrl(path: string): string {
  return `${SANDBOX_ORIGIN}/${path}`;
}

/** The virtual URL of a runtime's entry module named `name` (see `BrowserRuntimeBuild.entries`). */
export function runtimeEntryUrl(name: string): string {
  return sandboxUrl(`sandbox/${name}.js`);
}

/** The files given to the sandboxes, by virtual URL. */
export type SandboxFiles = ReadonlyMap<string, Blob>;

/** What the runtime offers the code it runs (`globalThis.__dpWasmSandbox`). */
export interface Sandbox {
  readonly files: SandboxFiles;
  /** Imports a module of the files given, by URL. */
  import(url: string): Promise<unknown>;
}

/** The runtime of the sandbox this code runs in. */
export function sandbox(): Sandbox {
  const found = (globalThis as { __dpWasmSandbox?: Sandbox }).__dpWasmSandbox;
  if (found === undefined) throw new Error("not running in a dp-wasm sandbox");
  return found;
}

/** A frame asks its parent for its files and entry module: `{ type, version }`. */
export const SANDBOX_BOOT = "dp-wasm:boot";
/**
 * The parent's answer: `{ type, files, entry, frameSrc }`, `frameSrc` being
 * the CSP sources of the frames it may load (bootstrap documents only).
 */
export const SANDBOX_LOAD = "dp-wasm:load";
/** A frame's entry module failed to load: `{ type, detail }`. */
export const SANDBOX_FAILED = "dp-wasm:failed";

/**
 * Called with its own source and `"frame"` in a `srcdoc` frame,
 * `"bootstrap"` in a frame loaded from a bootstrap document (see
 * `bootstrapDocument`), or `{ entry }` in a worker.
 */
const RUNTIME = String.raw`(runtime, mode) => {
  "use strict";
  const ORIGIN = "https://dp-wasm.invalid/";
  let files;
  const file = (url) => {
    const blob = files?.get(url);
    if (blob === undefined) throw new TypeError("no such file in the sandbox: " + url);
    return blob;
  };
  const resolve = (target) =>
    new URL(target instanceof Request ? target.url : String(target), ORIGIN).href;

  // No requests: only the files given.
  globalThis.fetch = async (input) => new Response(file(resolve(input)));

  const modules = new Map();
  const imports = /(\bfrom\s*|\bimport\s*)(["'])(\.{1,2}\/[^"'\n]*)\2/g;
  const load = (url) => {
    let module = modules.get(url);
    if (module === undefined) {
      module = (async () => {
        let source = await file(url).text();
        const dependencies = [...source.matchAll(imports)].map((match) =>
          load(new URL(match[3], url).href),
        );
        const loaded = await Promise.all(dependencies);
        let next = 0;
        source = source.replace(imports, (_, keyword, quote) => keyword + quote + loaded[next++] + quote);
        // Its virtual URL, not the blob: URL (import.meta is writable).
        source = "import.meta.url = " + JSON.stringify(url) + ";" + source;
        return URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      })();
      modules.set(url, module);
    }
    return module;
  };
  const importModule = async (url) => import(await load(resolve(url)));
  Object.defineProperty(globalThis, "__dpWasmSandbox", {
    value: Object.freeze({
      get files() {
        return files;
      },
      import: importModule,
    }),
  });

  const NativeWorker = globalThis.Worker;
  if (NativeWorker !== undefined) {
    globalThis.Worker = class extends NativeWorker {
      constructor(target, options) {
        if (options?.type !== "module") throw new TypeError("the sandbox runs module workers only");
        const entry = resolve(target);
        file(entry);
        const source = "(" + runtime + ")(" + JSON.stringify(runtime) + ", " + JSON.stringify({ entry }) + ");";
        const blob = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        try {
          super(blob, { ...options, type: "classic" });
        } finally {
          URL.revokeObjectURL(blob);
        }
        super.postMessage({ dpWasmFiles: files });
      }
    };
  }

  // Anyone may embed a bootstrap document and send it code to run: only in
  // a sandboxed frame, whose origin is opaque, does it run any, so the code
  // gets none of the bootstrap URL's origin (cookies, storage).
  if (mode === "bootstrap" && self.origin !== "null") {
    parent.postMessage({ type: "dp-wasm:failed", detail: "a bootstrap document runs only in a sandboxed frame" }, "*");
    return;
  }

  if (mode === "frame" || mode === "bootstrap") {
    // A bootstrap document has no policy of its own: it installs one with
    // the frames its parent lets it load before it loads anything, and runs
    // nothing but this until then.
    const SOURCES = /^(?:'none'|https?:\/\/(?:\*\.)?[a-z0-9.-]+(?::\d+)?(?: https?:\/\/(?:\*\.)?[a-z0-9.-]+(?::\d+)?)*)$/;
    const onMessage = (event) => {
      if (event.source !== parent || event.data?.type !== "dp-wasm:load") return;
      removeEventListener("message", onMessage);
      if (mode === "bootstrap") {
        const { frameSrc } = event.data;
        if (typeof frameSrc !== "string" || !SOURCES.test(frameSrc)) {
          parent.postMessage({ type: "dp-wasm:failed", detail: "expected the frames it may load" }, "*");
          return;
        }
        const policy = document.createElement("meta");
        policy.httpEquiv = "Content-Security-Policy";
        policy.content =
          "default-src 'none'; script-src blob: 'wasm-unsafe-eval'; worker-src blob:; frame-src " +
          frameSrc +
          "; base-uri 'none'; form-action 'none'";
        document.head.append(policy);
      }
      files = event.data.files;
      importModule(event.data.entry).catch((error) => {
        parent.postMessage({ type: "dp-wasm:failed", detail: String(error) }, "*");
      });
    };
    addEventListener("message", onMessage);
    let version = 0x811c9dc5;
    for (let i = 0; i < runtime.length; i++) version = Math.imul(version ^ runtime.charCodeAt(i), 0x01000193) >>> 0;
    parent.postMessage({ type: "dp-wasm:boot", version: version.toString(16) }, "*");
    return;
  }

  // A worker: its files come first; then the messages for its module, held
  // until the module listens for them (after the code that did has run: it
  // may add several listeners), or has loaded.
  const queue = [];
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    removeEventListener("message", hold);
    delete globalThis.addEventListener;
    delete globalThis.onmessage;
    for (const event of queue.splice(0)) {
      dispatchEvent(new MessageEvent("message", { data: event.data, ports: [...event.ports] }));
    }
  };
  const hold = (event) => {
    event.stopImmediatePropagation();
    if (files !== undefined) {
      queue.push(event);
      return;
    }
    if (!(event.data?.dpWasmFiles instanceof Map)) throw new TypeError("expected the sandbox's files");
    files = event.data.dpWasmFiles;
    importModule(mode.entry).then(release, (error) => {
      release();
      // Reported to the worker's owner as an error event.
      setTimeout(() => {
        throw error;
      });
    });
  };
  addEventListener("message", hold);
  const nativeAdd = globalThis.addEventListener.bind(globalThis);
  Object.defineProperty(globalThis, "addEventListener", {
    configurable: true,
    writable: true,
    value: (...args) => {
      nativeAdd(...args);
      if (args[0] === "message") queueMicrotask(release);
    },
  });
  let proto = Object.getPrototypeOf(globalThis);
  let onmessage;
  while (proto !== null && onmessage === undefined) {
    onmessage = Object.getOwnPropertyDescriptor(proto, "onmessage");
    proto = Object.getPrototypeOf(proto);
  }
  if (onmessage?.get !== undefined && onmessage.set !== undefined) {
    Object.defineProperty(globalThis, "onmessage", {
      configurable: true,
      get: () => onmessage.get.call(globalThis),
      set: (handler) => {
        onmessage.set.call(globalThis, handler);
        queueMicrotask(release);
      },
    });
  }
}`;

const BOOT = `(${RUNTIME})(${JSON.stringify(RUNTIME)}, "frame");`;

/** The runtime's version, as its frames report it (an FNV-1a hash of its source). */
function runtimeVersion(): string {
  let version = 0x811c9dc5;
  for (let i = 0; i < RUNTIME.length; i++) {
    version = Math.imul(version ^ RUNTIME.charCodeAt(i), 0x01000193) >>> 0;
  }
  return version.toString(16);
}
const VERSION = runtimeVersion();

/** The policy of a sandbox frame (`frameSrc`: the frames it may load). */
function sandboxPolicy(script: string, frameSrc: readonly string[]): string {
  return [
    "default-src 'none'",
    `script-src ${script} blob: 'wasm-unsafe-eval'`,
    "worker-src blob:",
    ...(frameSrc.length > 0 ? [`frame-src ${frameSrc.join(" ")}`] : []),
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

const srcdocs = new Map<string, Promise<string>>();

/**
 * The `srcdoc` of a sandbox frame: the CSP, and the runtime as its only
 * inline script, allowed by its hash.
 */
export function sandboxDocument(frameSrc: readonly string[] = []): Promise<string> {
  const key = frameSrc.join(" ");
  let srcdoc = srcdocs.get(key);
  if (srcdoc === undefined) {
    srcdoc = (async () => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(BOOT));
      const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
      const csp = sandboxPolicy(`'sha256-${hash}'`, frameSrc);
      return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><script>${BOOT}</script>`;
    })();
    srcdocs.set(key, srcdoc);
  }
  return srcdoc;
}

/**
 * The bootstrap document: what a sandbox frame loads from a bootstrap URL
 * instead of a `srcdoc`, the same for every frame. It has no policy until
 * its parent gives it its files and the frames it may load; it installs
 * one then, the same as a `srcdoc`'s, before it loads anything else.
 */
export function bootstrapDocument(): string {
  return `<!doctype html><meta charset="utf-8"><title>dp-wasm</title><script>(${RUNTIME})(${JSON.stringify(RUNTIME)}, "bootstrap");</script>`;
}

export interface SandboxFrameOptions {
  /** Where its bootstrap document is (see `bootstrapDocument`); a `srcdoc` without. */
  url?: string;
  /** The CSP sources of the frames it may load: none by default. */
  frameSrc?: readonly string[];
  /** It can't be given its files: its bootstrap document isn't this version's. */
  onFailed: (detail: string) => void;
}

/**
 * Creates a sandbox frame in `container` and gives it `files`, then runs
 * its `entry` module. Messages after that are the caller's.
 */
export async function startSandboxFrame(
  files: SandboxFiles,
  entry: string,
  container: HTMLElement,
  options: SandboxFrameOptions,
): Promise<HTMLIFrameElement> {
  const { url, frameSrc = [], onFailed } = options;
  const frame = document.createElement("iframe");
  // Its origin is opaque, also when it loads from a URL.
  frame.sandbox.add("allow-scripts");
  // No allowlist names an opaque origin but `*`.
  frame.allow = "cross-origin-isolated *";
  frame.hidden = true;
  if (url === undefined) frame.srcdoc = await sandboxDocument(frameSrc);
  else frame.src = url;
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) return;
    const data = event.data as { type?: unknown; version?: unknown } | null;
    if (data?.type !== SANDBOX_BOOT) return;
    removeEventListener("message", onMessage);
    if (data.version !== VERSION) {
      onFailed(
        `its bootstrap document (${url ?? "srcdoc"}) is another version's than the runner's`,
      );
      return;
    }
    frame.contentWindow?.postMessage(
      { type: SANDBOX_LOAD, files, entry, frameSrc: frameSrc.join(" ") || "'none'" },
      "*",
    );
  };
  addEventListener("message", onMessage);
  container.append(frame);
  return frame;
}
