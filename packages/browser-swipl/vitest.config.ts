/**
 * The in-browser runner's tests with SWI-Prolog (see the runner's
 * `test/browser/config.ts`).
 */
import { swiplBrowserRuntime } from "@dp-wasm/browser-swipl/build";
import { runnerTestConfig } from "../browser/test/browser/config.ts";

export default runnerTestConfig({
  root: new URL(".", import.meta.url),
  runtimes: [swiplBrowserRuntime()],
  // The editor's.
  dependencies: [
    "@codemirror/autocomplete",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/state",
    "@codemirror/view",
    "codemirror",
    "codemirror-lang-prolog",
  ],
});
