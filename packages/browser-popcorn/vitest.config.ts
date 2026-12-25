/**
 * The in-browser runner's tests with Popcorn (see the runner's
 * `test/browser/config.ts`).
 */
import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";
import { runnerTestConfig } from "../browser/test/browser/config.ts";
import * as commands from "./test/browser/commands.ts";

export default runnerTestConfig({
  root: new URL(".", import.meta.url),
  runtimes: [popcornBrowserRuntime()],
  commands,
  // The editor's.
  dependencies: [
    "@codemirror/autocomplete",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/state",
    "@codemirror/view",
    "codemirror",
    "codemirror-lang-elixir",
  ],
});
