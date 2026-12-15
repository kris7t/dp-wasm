import { serveSwiplWorker } from "@dp-wasm/runtime-swipl";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

// The Node worker shim supplies the same MessagePort entry point that a
// browser worker can use with its Emscripten factory.
globalThis.addEventListener(
  "message",
  (event: MessageEvent<unknown>) => {
    if (!(event.data instanceof MessagePort)) throw new Error("Missing SWI-Prolog worker port");
    serveSwiplWorker(event.data, initialize);
  },
  { once: true },
);
