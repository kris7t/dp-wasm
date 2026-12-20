/**
 * A SWI-Prolog VM's worker (see `SwiplRuntime`'s `workerUrl`): serves the
 * port its first message brings, with the pinned Emscripten factory. The
 * same module in Node's worker shim and in a browser's worker.
 */
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { serveSwiplWorker } from "./worker.ts";

globalThis.addEventListener(
  "message",
  (event: MessageEvent<unknown>) => {
    if (!(event.data instanceof MessagePort)) throw new Error("Missing SWI-Prolog worker port");
    serveSwiplWorker(event.data, initialize);
  },
  { once: true },
);
