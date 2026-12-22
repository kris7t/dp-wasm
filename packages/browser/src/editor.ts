/**
 * The editor: CodeMirror, in the workbench's frame, with a runtime's language
 * intelligence. Its entry module is generated from the runtimes the runner
 * is built with (see `build/sandbox.ts`).
 *
 * What the language VM replies is untrusted. It is shown as text, never as
 * HTML, and changes the text only where the student asks for it: by picking
 * a completion or formatting.
 */
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { indentWithTab } from "@codemirror/commands";
import type { LanguageSupport } from "@codemirror/language";
import { type Diagnostic, linter } from "@codemirror/lint";
import { EditorState, StateEffect, StateField, type Text } from "@codemirror/state";
import {
  EditorView,
  hoverTooltip,
  keymap,
  showTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import type { Completions, SignatureHelp, SourcePosition } from "@dp-wasm/core";
import { basicSetup } from "codemirror";

import type { LanguageHost } from "./language-host.ts";

/** A runtime's language in the editor: its `BrowserRuntimeBuild.editor` module's default export. */
export interface EditorLanguage {
  support: () => LanguageSupport;
  /** The file name diagnostics are for. */
  fileName: string;
  /** What is before the position while a name is typed, to complete it. */
  word: RegExp;
  /** What else before the position asks for completions, such as a `.`. */
  trigger: RegExp;
}

export interface EditorMount {
  runtime: string;
  source: string;
  language: LanguageHost;
  /** Called shortly after a change. */
  onChange: (source: string) => void;
}

export interface Editor {
  source(): string;
}
export type MountEditor = (parent: HTMLElement, options: EditorMount) => Editor;

const CHANGE_DELAY_MS = 200;
const CHECK_DELAY_MS = 600;
const SIGNATURE_DELAY_MS = 100;

const ICONS: Record<Completions[number]["kind"], string> = {
  function: "function",
  macro: "function",
  module: "namespace",
  attribute: "constant",
  variable: "variable",
  field: "property",
  keyword: "keyword",
};

/** A position the VM gave, wherever it is, as one in `doc`. */
function offset(doc: Text, { line, column }: SourcePosition): number {
  const at = doc.line(Math.min(line, doc.lines));
  return Math.min(at.from + column, at.to);
}

function position(doc: Text, pos: number): [line: number, column: number] {
  const line = doc.lineAt(pos);
  return [line.number, pos - line.from];
}

function element(name: string, className: string, ...children: (Node | string)[]): HTMLElement {
  const created = document.createElement(name);
  created.className = className;
  created.append(...children);
  return created;
}

function completions(host: LanguageHost, language: EditorLanguage) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(language.word);
    const typed = word !== null && word.from < word.to;
    if (!typed && !context.explicit && context.matchBefore(language.trigger) === null) return null;
    const { doc } = context.state;
    const found = await host.complete(doc.toString(), ...position(doc, context.pos));
    if (found === undefined || found.length === 0 || context.aborted) return null;
    // A name's sigil (`@`, `:`) may or may not be part of the names offered.
    let from = word?.from ?? context.pos;
    const sigil = /^[^\p{L}\d_]/u.exec(word?.text ?? "")?.[0];
    if (sigil !== undefined && !found.some(({ label }) => label.startsWith(sigil)))
      from += sigil.length;
    return {
      from,
      options: found.map(({ label, kind, detail, doc }): Completion => ({
        label,
        type: ICONS[kind],
        ...(detail !== "" && { detail }),
        ...(doc !== "" && { info: () => element("div", "cm-dp-doc", doc) }),
        boost: label.startsWith("__") ? -50 : kind === "variable" ? 10 : 0,
      })),
      validFor: /^[@:]?[\p{L}\d_]*[?!]?$/u,
    };
  };
}

function hover(host: LanguageHost) {
  return hoverTooltip(async (view, pos): Promise<Tooltip | null> => {
    const { doc } = view.state;
    const found = await host.hover(doc.toString(), ...position(doc, pos));
    if (found == null || found.items.length === 0 || view.state.doc !== doc) return null;
    const dom = element(
      "div",
      "cm-dp-doc",
      ...found.items.map(({ title, specs, doc }) =>
        element(
          "div",
          "",
          element("code", "cm-dp-title", title),
          ...specs.map((spec) => element("code", "cm-dp-spec", spec)),
          doc,
        ),
      ),
    );
    const from = Math.min(offset(doc, found.from), pos);
    return { pos: from, end: Math.max(offset(doc, found.to), pos), create: () => ({ dom }) };
  });
}

function signatureDom({ active, signatures }: NonNullable<SignatureHelp>): HTMLElement {
  return element(
    "div",
    "cm-dp-signature",
    ...signatures.map(({ name, params }) =>
      element(
        "div",
        "",
        `${name}(`,
        ...params.flatMap((param, index) => [
          ...(index > 0 ? [", "] : []),
          index === active ? element("strong", "", param) : param,
        ]),
        ")",
      ),
    ),
  );
}

/** Shows the signatures of the call the cursor is in, once something is typed there. */
function signatures(host: LanguageHost) {
  const setSignature = StateEffect.define<Tooltip | null>();
  const shown = StateField.define<Tooltip | null>({
    create: () => null,
    update(value, transaction) {
      for (const effect of transaction.effects) if (effect.is(setSignature)) return effect.value;
      return value && { ...value, pos: transaction.changes.mapPos(value.pos) };
    },
    provide: (field) => showTooltip.from(field),
  });
  const plugin = ViewPlugin.fromClass(
    class {
      #timer: ReturnType<typeof setTimeout> | undefined;
      readonly #view: EditorView;

      constructor(view: EditorView) {
        this.#view = view;
      }

      update(update: ViewUpdate) {
        const visible = update.state.field(shown) !== null;
        const typed = update.docChanged && update.transactions.some((t) => t.isUserEvent("input"));
        if (!typed && !(visible && (update.docChanged || update.selectionSet))) return;
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => void this.#ask(), SIGNATURE_DELAY_MS);
      }

      destroy() {
        clearTimeout(this.#timer);
      }

      async #ask() {
        const { state } = this.#view;
        const pos = state.selection.main.head;
        const found = await host.signature(state.doc.toString(), ...position(state.doc, pos));
        const now = this.#view.state;
        if (now.doc !== state.doc || now.selection.main.head !== pos) return;
        const tooltip: Tooltip | null =
          found == null ? null : { pos, above: true, create: () => ({ dom: signatureDom(found) }) };
        if (tooltip !== null || now.field(shown) !== null)
          this.#view.dispatch({ effects: setSignature.of(tooltip) });
      }
    },
  );
  const close = keymap.of([
    {
      key: "Escape",
      run: (view) => {
        if (view.state.field(shown) === null) return false;
        view.dispatch({ effects: setSignature.of(null) });
        return true;
      },
    },
  ]);
  return [shown, plugin, close];
}

function checker(host: LanguageHost, language: EditorLanguage) {
  return linter(
    async (view): Promise<Diagnostic[]> => {
      const { doc } = view.state;
      const found = await host.check(doc.toString(), language.fileName);
      return found.map(({ severity, message, from, to }) => {
        const start = offset(doc, from);
        // To the end of the line, unless the compiler tells.
        const end = to === null ? doc.lineAt(start).to : offset(doc, to);
        return { from: Math.min(start, end), to: Math.max(start, end), severity, message };
      });
    },
    { delay: CHECK_DELAY_MS },
  );
}

/** Replaces only what formatting changes, so that the cursor stays where it is. */
async function format(host: LanguageHost, view: EditorView): Promise<void> {
  const { doc } = view.state;
  const old = doc.toString();
  const formatted = await host.format(old);
  if (formatted === undefined || formatted === old || view.state.doc !== doc) return;
  let from = 0;
  while (from < old.length && old[from] === formatted[from]) from++;
  let end = 0;
  const most = Math.min(old.length, formatted.length) - from;
  while (end < most && old.at(-1 - end) === formatted.at(-1 - end)) end++;
  view.dispatch({
    changes: { from, to: old.length - end, insert: formatted.slice(from, formatted.length - end) },
    userEvent: "format",
  });
}

const theme = EditorView.theme({
  "&": { height: "100vh", fontSize: "14px" },
  ".cm-scroller": { fontFamily: "ui-monospace, monospace" },
  ".cm-dp-doc": {
    whiteSpace: "pre-wrap",
    maxWidth: "40em",
    maxHeight: "20em",
    overflow: "auto",
    padding: "4px 8px",
  },
  ".cm-dp-title, .cm-dp-spec": { display: "block" },
  ".cm-dp-title": { fontWeight: "bold" },
  ".cm-dp-signature": { padding: "2px 8px", fontFamily: "ui-monospace, monospace" },
  // CodeMirror draws these with images, which the frame's CSP refuses.
  ".cm-lintRange": { backgroundImage: "none !important" },
  ".cm-lintRange-error": { textDecoration: "underline wavy #d11" },
  ".cm-lintRange-warning": { textDecoration: "underline wavy #c80" },
  ".cm-lintRange-info, .cm-lintRange-hint": { textDecoration: "underline dotted #999" },
});

/** The editor for the runtimes given, by id. */
export function editorOf(languages: Readonly<Record<string, EditorLanguage>>): MountEditor {
  return (parent, { runtime, source, language: host, onChange }) => {
    const language = Object.hasOwn(languages, runtime) ? languages[runtime] : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changes = EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        onChange(update.view.state.doc.toString());
      }, CHANGE_DELAY_MS);
    });
    // In a shadow root, CodeMirror makes its styles with `CSSStyleSheet`,
    // which the frame's CSP allows; in the document it would need `<style>`.
    parent.style.margin = "0";
    const container = element("div", "");
    const root = container.attachShadow({ mode: "open" });
    parent.append(container);
    const view = new EditorView({
      parent: root,
      root,
      state: EditorState.create({
        doc: source,
        extensions: [
          language === undefined
            ? []
            : [
                autocompletion({ override: [completions(host, language)] }),
                hover(host),
                signatures(host),
                checker(host, language),
                keymap.of([
                  {
                    key: "Shift-Alt-f",
                    run: (view) => {
                      void format(host, view);
                      return true;
                    },
                  },
                ]),
                language.support(),
              ],
          basicSetup,
          keymap.of([indentWithTab]),
          theme,
          changes,
        ],
      }),
    });
    return { source: () => view.state.doc.toString() };
  };
}
