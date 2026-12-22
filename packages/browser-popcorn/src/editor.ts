/** Elixir in the editor (the module `build/index.ts` names). */
import type { EditorLanguage } from "@dp-wasm/browser/editor";
import { elixir } from "codemirror-lang-elixir";

const language: EditorLanguage = {
  support: elixir,
  fileName: "submission.exs",
  word: /[@:]?[\p{L}\d_]+[?!]?|[@:]/u,
  trigger: /[.%&]/,
};

export default language;
