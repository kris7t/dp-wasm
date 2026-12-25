/** Prolog in the editor (see `openEditor` in `@dp-wasm/browser/editor`). */
import type { EditorLanguage } from "@dp-wasm/browser/editor";
import { SWIPL_RUNTIME } from "@dp-wasm/runtime-swipl";
import { prolog as support } from "codemirror-lang-prolog";

export const prolog: EditorLanguage = {
  runtime: SWIPL_RUNTIME.id,
  support,
  fileName: "submission.pl",
  word: /[\p{L}\d_]+/u,
  words: true,
};
