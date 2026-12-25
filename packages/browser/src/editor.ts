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
import { setDiagnostics } from "@codemirror/lint";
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
import type { JobResult } from "@dp-wasm/model";
import { basicSetup } from "codemirror";

import type { GradingPackage } from "./grading-package.ts";
import type { LanguageClient } from "./language-client.ts";
import {
  checkFinished,
  compilationFinished,
  compilationStarted,
  isChecked,
  marksField,
  offset,
  shownMarks,
} from "./marks.ts";
import type { BrowserRunner, GradeOptions } from "./runner.ts";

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
   * `language: true` (see `loadSandboxAssets`), and to grade with: the editor
   * only highlights without.
   */
  runner?: BrowserRunner;
  /** Called with the text shortly after each change, and at the latest when the editor closes. */
  onChange?: (source: string) => void;
}

/** An open editor. */
export interface Editor {
  /**
   * Resolves once the language VM has loaded, or can't. The student can edit
   * before, but completions and the like only come then. Never rejects.
   */
  readonly ready: Promise<void>;
  /** The text as it is now: the student's, to check as any submission. */
  source(): string;
  /**
   * Grades the text as it is now with the editor's runner, as its `grade` does,
   * and marks what compiling it found, in place of what the last time did. The
   * student may edit the text meanwhile: the marks move with it. Rejects if the
   * runner does, or if the editor has none.
   */
  grade(assignment: GradingPackage, submission: string, options?: GradeOptions): Promise<JobResult>;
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

/** What opens signature help, as in ElixirLS. */
const SIGNATURE_TRIGGER = /[(,]/;

/** Shows the signatures of the call the cursor is in, from a trigger until it leaves the call. */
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
        let typed = "";
        if (update.transactions.some((t) => t.isUserEvent("input")))
          update.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
            typed += inserted.toString();
          });
        const triggered = SIGNATURE_TRIGGER.test(typed);
        if (!triggered && !(visible && (update.docChanged || update.selectionSet))) return;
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

/** Changes the marks (see `marks.ts`), and shows them. */
function mark(view: EditorView, effect: StateEffect<unknown>): void {
  view.dispatch({ effects: effect });
  view.dispatch(setDiagnostics(view.state, shownMarks(view.state)));
}

/** Has the language VM, if any, check the text once the student stops typing. */
function checker(host: LanguageClient | undefined, language: EditorLanguage | undefined) {
  return ViewPlugin.fromClass(
    class {
      #timer: ReturnType<typeof setTimeout> | undefined;
      /** The text being checked. */
      #checking: Text | undefined;
      #closed = false;
      readonly #view: EditorView;

      constructor(view: EditorView) {
        this.#view = view;
        this.#schedule();
      }

      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        this.#schedule();
        // Nobody needs the result about the old text, unless a compilation does.
        if (this.#checking === undefined) return;
        this.#checking = undefined;
        host?.cancelChecks();
      }

      destroy() {
        this.#closed = true;
        clearTimeout(this.#timer);
      }

      #schedule() {
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => void this.check(), CHECK_DELAY_MS);
      }

      /** Has the text checked, starting now if it hasn't, even if it changes. */
      keep() {
        if (this.#checking === this.#view.state.doc) host?.keepCheck();
        else void this.check(true);
      }

      /** Checks the text now, unless it has been. */
      async check(keep = false) {
        clearTimeout(this.#timer);
        const { state } = this.#view;
        const { doc } = state;
        if (isChecked(state) || this.#checking === doc) return;
        this.#checking = doc;
        const diagnostics =
          host && language ? await host.check(doc.toString(), language.fileName, { keep }) : [];
        if (this.#checking === doc) this.#checking = undefined;
        if (!this.#closed) mark(this.#view, checkFinished.of({ doc, diagnostics }));
      }
    },
    { provide: () => marksField },
  );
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
    // Not a key binding: on macOS, Option types characters (this one `Ï`), so
    // CodeMirror doesn't match it with bindings.
    EditorView.domEventHandlers({
      keydown: (event, view) => {
        const { code, shiftKey, altKey, ctrlKey, metaKey } = event;
        if (code !== "KeyF" || !shiftKey || !altKey || ctrlKey || metaKey) return false;
        void format(host, view);
        return true;
      },
    }),
  ];
}

/** Opens an editor in the page. */
export function openEditor(options: EditorOptions): Editor {
  const { parent, source, language, runner, onChange } = options;
  const host = language && runner?.language(language.runtime);
  // The first completions load much of the VM's code. After a letter, they are
  // much faster than after nothing, which everything completes.
  const ready = Promise.resolve(host?.complete("a", 1, 1)).then(() => undefined);

  let closed = false;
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
  const checks = checker(host, language);
  const view = new EditorView({
    parent: root,
    root,
    state: EditorState.create({
      doc: source,
      extensions: [
        language && host ? intelligence(host, language) : [],
        checks,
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
    ready,
    source: () => view.state.doc.toString(),
    grade: async (assignment, submission, options) => {
      if (runner === undefined) throw new Error("the editor has no runner to grade with");
      const id = {};
      const source = view.state.doc.toString();
      view.dispatch({ effects: compilationStarted.of(id) });
      // What it finds is compared with what checking the same text does.
      view.plugin(checks)?.keep();
      const result = await runner.grade(assignment, submission, source, options);
      // The marks stay if the text may not have been compiled.
      if (!closed && result.status !== "infrastructure_error")
        mark(view, compilationFinished.of({ id, diagnostics: result.compile.diagnostics }));
      return result;
    },
    close: () => {
      closed = true;
      if (timer !== undefined) changed();
      host?.stop();
      view.destroy();
      container.remove();
    },
  };
}
