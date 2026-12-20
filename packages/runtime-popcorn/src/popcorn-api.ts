/**
 * The parts of Popcorn's JS API (`index.mjs` in the cooked bundle) that the
 * adapter uses, including private members it overrides or replaces. Pinned to
 * Popcorn 1.0.2 (`test/integration/bundle.test.ts` checks the bundle); check these when
 * upgrading.
 */

export type PopcornResult<T> = { ok: true; data: T } | { ok: false; error: { message?: string } };

export interface OtpErrorPayload {
  kind: string;
  data: unknown;
}

export interface PopcornOptions {
  onStdout: (chunk: string) => void;
  onStderr: (chunk: string) => void;
  onError: (event: OtpErrorPayload) => void;
  beam: {
    maxMemory: { desktop: string; mobile: string };
    /** Emulator flags, replacing Popcorn's default scheduler flags. */
    emulatorArgs: readonly string[];
  };
}

export interface PopcornInstance {
  boot(): Promise<PopcornInstance>;
  tryCall(
    target: string,
    request: unknown,
    options: { timeoutMs: number },
  ): Promise<PopcornResult<unknown>>;
  trySend(target: unknown, payload: unknown): Promise<PopcornResult<null>>;
  onEvent(handler: (event: unknown) => void): () => void;
  deinit(): void;
  /** Private: the worker running the VM, created by the constructor. */
  readonly vmWorker: Worker;
  /**
   * Private: handles the worker's messages; the constructor adds it to
   * `vmWorker` as a `message` listener, and `deinit()` removes it.
   */
  readonly onWorkerMessage: (event: MessageEvent) => void;
}

/**
 * Private: evaluates JS sent by Elixir (`:wasm.run_js/2`). Overridden to
 * refuse, although the adapter stops a VM that asks before it gets here.
 */
interface RunJsPrototype {
  runJs(this: RunJsPrototype, request: unknown): Promise<void>;
  sendRunJsReply(request: unknown, payload: { ok: false; error: string }): void;
}

export interface PopcornClass {
  new (options: PopcornOptions): PopcornInstance;
  prototype: RunJsPrototype;
}

const loaded = new Map<string, Promise<PopcornClass>>();

/**
 * Imports the bundle's `index.mjs` (once per bundle URL) and disables
 * JavaScript evaluation requested from Elixir: under Node it would run in the
 * host with full privileges.
 */
export function loadPopcorn(
  bundleUrl: URL,
  importModule: (href: string) => Promise<unknown> = (href) => import(/* @vite-ignore */ href),
): Promise<PopcornClass> {
  const href = new URL("index.mjs", bundleUrl).href;
  let popcorn = loaded.get(href);
  if (popcorn === undefined) {
    popcorn = (importModule(href) as Promise<{ Popcorn: PopcornClass }>).then(({ Popcorn }) => {
      Popcorn.prototype.runJs = function (request) {
        this.sendRunJsReply(request, {
          ok: false,
          error: "Error: JavaScript interop is disabled in the sandbox",
        });
        return Promise.resolve();
      };
      return Popcorn;
    });
    loaded.set(href, popcorn);
  }
  return popcorn;
}
