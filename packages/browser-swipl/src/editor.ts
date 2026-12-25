/** Prolog in the editor (see `openEditor` in `@dp-wasm/browser/editor`). */
import {
  continuedIndent,
  indentNodeProp,
  indentUnit,
  LanguageSupport,
  type TreeIndentContext,
} from "@codemirror/language";
import type { EditorLanguage } from "@dp-wasm/browser/editor";
import { SWIPL_RUNTIME } from "@dp-wasm/runtime-swipl";
import { prologLanguage } from "codemirror-lang-prolog";

/**
 * Aligns what is in brackets with what follows the opening one, and the
 * closing one, `;` and `->` with the opening one.
 */
function bracketIndent(context: TreeIndentContext): number | null {
  const { node, state, pos, textAfter } = context;
  const open = node.getChild("(") ?? node.getChild("[") ?? node.getChild("{");
  if (open === null) return context.continue();
  // The editor closes brackets itself: more is to come before that one.
  const unfinished = /(?:[,;|]|->)\s*$/.test(state.sliceDoc(open.to, pos));
  const outer = /^\s*(?:;|\*?->)/.test(textAfter) || (/^\s*[)\]}]/.test(textAfter) && !unfinished);
  const line = state.doc.lineAt(open.from);
  const content = /^\s*(?=[^\s%])/.exec(state.sliceDoc(open.to, Math.min(line.to, pos)));
  if (content === null) return context.baseIndent + (outer ? 0 : context.unit);
  return context.column(outer ? open.from : open.to + content[0].length);
}

// The package only highlights.
const language = prologLanguage.configure({
  props: [
    indentNodeProp.add({
      "Rule Command Query": continuedIndent(),
      "Application Parentheses List Dict CodeBlock": bracketIndent,
    }),
  ],
});

export const prolog: EditorLanguage = {
  runtime: SWIPL_RUNTIME.id,
  support: () =>
    new LanguageSupport(language, [
      indentUnit.of("    "),
      language.data.of({ indentOnInput: /^\s*(?:;|\*?->|[)\]}])$/ }),
    ]),
  fileName: "submission.pl",
  word: /[\p{L}\d_]+/u,
  words: true,
};
