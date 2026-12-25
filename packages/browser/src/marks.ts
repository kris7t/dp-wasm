/**
 * The marks of the editor's text: what the live check and what compiling
 * found. Each has its own lifecycle, and all move with the text:
 *
 * - Live marks are replaced by each check of the text as it is now.
 * - Compiler marks are replaced by the next compilation that finishes. Its
 *   result is about the text it started with, so it moves through the edits
 *   made meanwhile.
 *
 * Where both find the same problem, only the live mark stays, which has the
 * better position, but as severe and worded as the compiler's. From then on
 * the live check decides: once it doesn't find the problem, it's fixed.
 *
 * This only computes the marks; `editor.ts` runs the checks and shows them.
 */
import {
  type ChangeDesc,
  ChangeSet,
  type EditorState,
  MapMode,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import type { LanguageDiagnostic } from "@dp-wasm/core";
import type { CompileDiagnostic, Severity, SourcePosition } from "@dp-wasm/model";

export interface Mark {
  readonly from: number;
  readonly to: number;
  readonly severity: Severity;
  readonly message: string;
  readonly code?: string | undefined;
}

interface LiveMark extends Mark {
  /** What the compiler found, too. */
  readonly compiled?: Pick<Mark, "severity" | "message"> | undefined;
}

interface Compilation {
  /** Tells it from others. */
  readonly id: object;
  /** The text being compiled, and the edits since. */
  readonly doc: Text;
  readonly changes: ChangeDesc;
  /** The live marks of `doc`; missing until it's checked. */
  readonly live?: readonly LiveMark[];
  /** Whether a later text has been checked. */
  readonly checkedSince: boolean;
  /** What compiling found in `doc`, once it finished. */
  readonly found?: readonly Mark[];
}

interface Marks {
  readonly live: readonly LiveMark[];
  /** What only compiling found. */
  readonly compiled: readonly Mark[];
  /** That the last check failed, which tells nothing about other marks. */
  readonly failure?: Mark | undefined;
  /** How checking the text as it is now went; missing until then. */
  readonly checked?: "done" | "failed" | undefined;
  readonly compilation?: Compilation | undefined;
}

interface CheckResult {
  readonly doc: Text;
  /** `null` if the check failed. */
  readonly diagnostics: readonly LanguageDiagnostic[] | null;
}

/** What the live check of `doc` found. */
export const checkFinished = StateEffect.define<CheckResult>();
/** The text is being compiled. Replaces a compilation that hasn't finished. */
export const compilationStarted = StateEffect.define<object>();
/** What the compilation `id` found. */
export const compilationFinished = StateEffect.define<{
  id: object;
  diagnostics: readonly CompileDiagnostic[];
}>();

const CHECK_FAILED: LanguageDiagnostic = {
  severity: "error",
  message: "Compiling this code failed: it may take too much time or memory.",
  from: { line: 1, column: 0 },
  to: null,
};

/** A position a VM gave, wherever it is, as one in `doc`. */
export function offset(doc: Text, { line, column }: SourcePosition): number {
  const at = doc.line(Math.min(line, doc.lines));
  return Math.min(at.from + column, at.to);
}

function toMarks(
  doc: Text,
  diagnostics: readonly (CompileDiagnostic | LanguageDiagnostic)[],
): Mark[] {
  return diagnostics.flatMap(({ severity = "error", message, code, from, to }) => {
    // The page shows those that aren't about one place.
    if (from === undefined) return [];
    const start = offset(doc, from);
    // To the end of the line, unless the VM tells.
    const end = to ? offset(doc, to) : doc.lineAt(start).to;
    return [{ from: Math.min(start, end), to: Math.max(start, end), severity, message, code }];
  });
}

/** Without the marks whose text was deleted. */
function move<T extends Mark>(marks: readonly T[], changes: ChangeDesc): T[] {
  return marks.flatMap((mark) => {
    if (mark.from === mark.to) {
      const at = changes.mapPos(mark.from, 1, MapMode.TrackDel);
      return at === null ? [] : [{ ...mark, from: at, to: at }];
    }
    const from = changes.mapPos(mark.from, 1);
    const to = changes.mapPos(mark.to, -1);
    return from < to ? [{ ...mark, from, to }] : [];
  });
}

/** Whether both are about the same problem: the compiler may only tell the line. */
function same(doc: Text, a: Mark, b: Mark): boolean {
  return (
    (a.message === b.message || (a.code !== undefined && a.code === b.code)) &&
    doc.lineAt(a.from).number === doc.lineAt(b.from).number
  );
}

/**
 * Attaches to the marks in `live` what compiling found of the same problems,
 * either itself or attached to live marks `before`. What was attached and
 * isn't found any more is gone.
 */
function attach(
  doc: Text,
  live: readonly Mark[],
  before: readonly LiveMark[],
  compiled: readonly Mark[],
): Pick<Marks, "live" | "compiled"> {
  return {
    live: live.map(({ from, to, severity, message, code }) => {
      const mark = { from, to, severity, message, code };
      const found =
        compiled.find((other) => same(doc, mark, other)) ??
        before.find((other) => other.compiled && same(doc, mark, other))?.compiled;
      return found ? { ...mark, compiled: found } : mark;
    }),
    compiled: compiled.filter((mark) => !live.some((other) => same(doc, mark, other))),
  };
}

function edited(marks: Marks, changes: ChangeDesc): Marks {
  const { live, compiled, failure, compilation } = marks;
  return {
    live: move(live, changes),
    compiled: move(compiled, changes),
    failure: failure && move([failure], changes)[0],
    compilation: compilation && {
      ...compilation,
      changes: compilation.changes.composeDesc(changes),
    },
  };
}

function checked(marks: Marks, now: Text, { doc, diagnostics }: CheckResult): Marks {
  const found = diagnostics && toMarks(doc, diagnostics);
  const { compilation } = marks;
  let next = marks;
  if (doc === now) {
    next = found
      ? {
          ...marks,
          ...attach(now, found, marks.live, marks.compiled),
          failure: undefined,
          checked: "done",
          compilation: compilation && { ...compilation, checkedSince: compilation.doc !== doc },
        }
      : { ...marks, failure: toMarks(doc, [CHECK_FAILED])[0], checked: "failed" };
  } else if (found && compilation?.doc === doc && !compilation.checkedSince) {
    // Newer than the live marks there are, although the text has changed.
    const moved = move(found, compilation.changes);
    next = { ...marks, ...attach(now, moved, marks.live, marks.compiled) };
  }
  if (compilation?.doc !== doc || compilation.live) return next;
  return settled({ ...next, compilation: { ...compilation, live: found ?? [] } }, now);
}

/**
 * Shows what compiling found, if it finished. Problems are attached in the
 * text it's about: one that the live check found there, but doesn't now, has
 * been fixed meanwhile.
 */
function settled(marks: Marks, now: Text): Marks {
  const { compilation } = marks;
  if (compilation?.found === undefined) return marks;
  const { doc, changes, found, live } = compilation;
  const then = attach(doc, live ?? [], [], found);
  return {
    ...marks,
    ...attach(now, marks.live, move(then.live, changes), move(then.compiled, changes)),
    // Until its text is checked, it can't tell what has been fixed.
    compilation: live ? undefined : compilation,
  };
}

/** Keeps the marks in the editor's state. */
export const marksField = StateField.define<Marks>({
  create: () => ({ live: [], compiled: [] }),
  update(marks, transaction) {
    const now = transaction.newDoc;
    let next = transaction.docChanged ? edited(marks, transaction.changes.desc) : marks;
    for (const effect of transaction.effects) {
      if (effect.is(checkFinished)) next = checked(next, now, effect.value);
      else if (effect.is(compilationStarted)) {
        const { live, checked } = next;
        next = {
          ...next,
          compilation: {
            id: effect.value,
            doc: now,
            changes: ChangeSet.empty(now.length).desc,
            ...(checked && { live: checked === "done" ? live : [] }),
            checkedSince: false,
          },
        };
      } else if (effect.is(compilationFinished)) {
        const { compilation } = next;
        // Another has started since, or it has already finished.
        if (compilation?.id !== effect.value.id || compilation.found) continue;
        const found = toMarks(compilation.doc, effect.value.diagnostics);
        next = settled({ ...next, compilation: { ...compilation, found } }, now);
      }
    }
    return next;
  },
});

/** Whether the text as it is now has been checked. */
export function isChecked(state: EditorState): boolean {
  return state.field(marksField).checked !== undefined;
}

/** The marks to show, each problem once. */
export function shownMarks(state: EditorState): Mark[] {
  const { failure, compiled, live } = state.field(marksField);
  const shown = new Map<string, Mark>();
  for (const { from, to, severity, message } of [
    ...(failure ? [failure] : []),
    ...compiled,
    ...live.map((mark) => ({ ...mark, ...mark.compiled, from: mark.from, to: mark.to })),
  ]) {
    const key = `${String(from)} ${message}`;
    if (!shown.has(key)) shown.set(key, { from, to, severity, message });
  }
  return [...shown.values()];
}
