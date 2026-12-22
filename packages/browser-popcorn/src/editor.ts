/** Elixir in the editor (see `openEditor` in `@dp-wasm/browser/editor`). */
import type { EditorLanguage } from "@dp-wasm/browser/editor";
import { RUNTIME_ID } from "@dp-wasm/runtime-popcorn";
import { elixir as support } from "codemirror-lang-elixir";

export const elixir: EditorLanguage = {
  runtime: RUNTIME_ID,
  support,
  fileName: "submission.exs",
  word: /[@:]?[\p{L}\d_]+[?!]?|[@:]/u,
  trigger: /[.%&]/,
};
