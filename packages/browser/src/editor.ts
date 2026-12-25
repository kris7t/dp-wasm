/**
 * The editor: CodeMirror, in the page, with language intelligence from a VM
 * of the runner's (see `language-host.ts`). A module of its own, so that
 * pages that only grade don't load CodeMirror.
 *
 * What the language VM replies is untrusted. It is shown as text, never as
 * HTML, and changes the text only where the student asks for it: by picking
 * a completion or formatting.
 */
import {
  autocompletion,
  completeAnyWord,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { indentWithTab } from "@codemirror/commands";
import { type LanguageSupport, syntaxTree } from "@codemirror/language";
import { type Diagnostic, forceLinting, linter } from "@codemirror/lint";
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
import type { Completions, SignatureHelp } from "@dp-wasm/core";
import type { CompileDiagnostic, SourcePosition } from "@dp-wasm/model";
import { basicSetup } from "codemirror";

import type { LanguageClient } from "./language-client.ts";
import type { BrowserRunner } from "./runner.ts";

/** A runtime's language in the editor. */
export interface EditorLanguage {
  /** The runtime's id, whose language VM to ask. */
  runtime: string;
  support: () => LanguageSupport;
  /** The file name diagnostics are for. */
  fileName: string;
  /** What is before the position while a name is typed, to complete it. */
  word: RegExp;
  /** What else before the position asks for completions, such as a `.`. */
  trigger?: RegExp;
  /**
   * Whether to offer the words of the text, too, for what the language VM
   * doesn't: Prolog's variables, and predicates after a quote left open.
   */
  words?: boolean;
}

export interface EditorOptions {
  /** What the editor fills. */
  parent: HTMLElement;
  source: string;
  /** The language to edit; plain text without. */
  language?: EditorLanguage;
  /**
   * The runner whose VMs to ask, with sandbox files loaded with
   * `language: true` (see `loadSandboxAssets`): the editor only highlights
   * without.
   */
  runner?: BrowserRunner;
  /** Called with the text shortly after each change, and at the latest when the editor closes. */
  onChange?: (source: string) => void;
}

/** An open editor. */
export interface Editor {
  /** The text as it is now: the student's, to check as any submission. */
  source(): string;
  /**
   * Marks what grading `source` told of it (`compile.diagnostics` of the
   * result), such as errors that only compiling finds, until the next change.
   * Does nothing if the text has changed since.
   */
  showDiagnostics(source: string, diagnostics: readonly CompileDiagnostic[]): void;
  /** Removes the editor and its language VM. */
  close(): void;
}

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

function completions(host: LanguageClient, language: EditorLanguage) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(language.word);
    const typed = word !== null && word.from < word.to;
    const triggered = language.trigger && context.matchBefore(language.trigger) !== null;
    if (!typed && !context.explicit && !triggered) return null;
    const { doc } = context.state;
    const found = await host.complete(doc.toString(), ...position(doc, context.pos));
    if (context.aborted) return null;
    const offered = new Set(found.map(({ label }) => label));
    const inText = language.words ? await completeAnyWord(context) : null;
    const words = (inText?.options ?? []).filter(({ label }) => !offered.has(label));
    if (found.length === 0 && words.length === 0) return null;
    // A name's sigil (`@`, `:`) may or may not be part of the names offered.
    let from = word?.from ?? context.pos;
    const sigil = /^[^\p{L}\d_]/u.exec(word?.text ?? "")?.[0];
    if (sigil !== undefined && !found.some(({ label }) => label.startsWith(sigil)))
      from += sigil.length;
    return {
      from,
      options: [
        ...found.map(({ label, kind, detail, doc }): Completion => ({
          label,
          type: ICONS[kind],
          ...(detail !== "" && { detail }),
          ...(doc !== "" && { info: () => element("div", "cm-dp-doc", doc) }),
          boost: label.startsWith("__") ? -50 : kind === "variable" ? 10 : 0,
        })),
        ...words,
      ],
      validFor: /^[@:]?[\p{L}\d_]*[?!]?$/u,
    };
  };
}

function hover(host: LanguageClient) {
  return hoverTooltip(async (view, pos): Promise<Tooltip | null> => {
    const { doc } = view.state;
    if (syntaxTree(view.state).resolveInner(pos).name.endsWith("Comment")) return null;
    const found = await host.hover(doc.toString(), ...position(doc, pos));
    if (found === null || found.items.length === 0 || view.state.doc !== doc) return null;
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
function signatures(host: LanguageClient) {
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
          found === null
            ? null
            : { pos, above: true, create: () => ({ dom: signatureDom(found) }) };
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

const setCompiled = StateEffect.define<readonly CompileDiagnostic[]>();
/** What grading told of the text as it is now. */
const compiled = StateField.define<readonly CompileDiagnostic[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setCompiled)) return effect.value;
    return transaction.docChanged ? [] : value;
  },
});

/** Marks what grading told of the text, and what the language VM does, if any. */
function checker(host: LanguageClient | undefined, language: EditorLanguage | undefined) {
  const source = async ({ state }: EditorView): Promise<Diagnostic[]> => {
    const { doc } = state;
    const checked = host && language ? await host.check(doc.toString(), language.fileName) : [];
    const marks = new Map<string, Diagnostic>();
    for (const { severity = "error", message, from, to } of [
      ...state.field(compiled),
      ...checked,
    ]) {
      // The page shows those that aren't about one place.
      if (from === undefined) continue;
      const start = offset(doc, from);
      // To the end of the line, unless the compiler tells.
      const end = to ? offset(doc, to) : doc.lineAt(start).to;
      const key = `${String(start)} ${message}`;
      // Both can find the same.
      if (marks.has(key)) continue;
      marks.set(key, { from: Math.min(start, end), to: Math.max(start, end), severity, message });
    }
    return [...marks.values()];
  };
  return [
    compiled,
    linter(source, {
      delay: CHECK_DELAY_MS,
      needsRefresh: ({ startState, state }) => startState.field(compiled) !== state.field(compiled),
    }),
  ];
}

/** Replaces only what formatting changes, so that the cursor stays where it is. */
async function format(host: LanguageClient, view: EditorView): Promise<void> {
  const { doc } = view.state;
  const old = doc.toString();
  const formatted = await host.format(old);
  if (formatted === null || formatted === old || view.state.doc !== doc) return;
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
  "&": { height: "100%", fontSize: "14px" },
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
  // CodeMirror draws these with `data:` images, which a page's CSP may refuse.
  ".cm-lintRange": { backgroundImage: "none !important" },
  ".cm-lintRange-error": { textDecoration: "underline wavy #d11" },
  ".cm-lintRange-warning": { textDecoration: "underline wavy #c80" },
  ".cm-lintRange-info, .cm-lintRange-hint": { textDecoration: "underline dotted #999" },
});

/** The extensions that ask the language VM. */
function intelligence(host: LanguageClient, language: EditorLanguage) {
  return [
    // By prefix: a looser match, such as `:beam_block` for `:ok`, would have
    // Enter replace what is already complete.
    autocompletion({ override: [completions(host, language)], filterStrict: true }),
    hover(host),
    signatures(host),
    keymap.of([
      {
        key: "Shift-Alt-f",
        run: (view) => {
          void format(host, view);
          return true;
        },
      },
    ]),
  ];
}

/** Opens an editor in the page. */
export function openEditor(options: EditorOptions): Editor {
  const { parent, source, language, runner, onChange } = options;
  const host = language && runner?.language(language.runtime);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = undefined;
    onChange?.(view.state.doc.toString());
  };
  // In a shadow root, the page's style sheets don't reach the editor, and
  // CodeMirror makes its own with `CSSStyleSheet`, which the page's CSP needn't
  // allow; in the document it would need `<style>`.
  const container = element("div", "");
  container.style.height = "100%";
  const root = container.attachShadow({ mode: "open" });
  parent.append(container);
  const view = new EditorView({
    parent: root,
    root,
    state: EditorState.create({
      doc: source,
      extensions: [
        language && host ? intelligence(host, language) : [],
        checker(host, language),
        language?.support() ?? [],
        basicSetup,
        keymap.of([indentWithTab]),
        theme,
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          clearTimeout(timer);
          timer = setTimeout(changed, CHANGE_DELAY_MS);
        }),
      ],
    }),
  });
  return {
    source: () => view.state.doc.toString(),
    showDiagnostics: (source, diagnostics) => {
      if (view.state.doc.toString() !== source) return;
      view.dispatch({ effects: setCompiled.of(diagnostics) });
      forceLinting(view);
    },
    close: () => {
      if (timer !== undefined) changed();
      host?.stop();
      view.destroy();
      container.remove();
    },
  };
}
