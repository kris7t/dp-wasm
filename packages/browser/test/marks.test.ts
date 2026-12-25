/** The editor's marks through checks, compilations and edits (see `src/marks.ts`). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { EditorState, type StateEffect } from "@codemirror/state";
import type { LanguageDiagnostic } from "@dp-wasm/core";
import type { CompileDiagnostic } from "@dp-wasm/model";
import fc from "fast-check";

import {
  checkFinished,
  compilationFinished,
  compilationStarted,
  isChecked,
  marksField,
  shownMarks,
} from "../src/marks.ts";

/** Undefined, as each finds it: only the live check knows which word. */
const live = (line: number, name: string, column = 5): LanguageDiagnostic => ({
  severity: "warning",
  message: `Undefined: ${name}`,
  from: { line, column },
  to: { line, column: column + name.length },
  code: `undefined ${name}`,
});
const undefinedAt = (line: number, name: string): CompileDiagnostic => ({
  severity: "error",
  message: `Unknown: ${name}`,
  from: { line, column: 0 },
  code: `undefined ${name}`,
});
/** What only compiling finds. */
const redefined = (line: number): CompileDiagnostic => ({
  severity: "error",
  message: "Redefined",
  from: { line, column: 0 },
});

class Session {
  state: EditorState;

  constructor(doc: string) {
    this.state = EditorState.create({ doc, extensions: [marksField] });
  }

  /** Starts a check of the text as it is; the result comes with the function returned. */
  check() {
    const { doc } = this.state;
    return (...diagnostics: LanguageDiagnostic[] | [null]) => {
      const found = diagnostics[0] === null ? null : (diagnostics as LanguageDiagnostic[]);
      this.#apply(checkFinished.of({ doc, diagnostics: found }));
    };
  }

  /** The same for a compilation. */
  compile() {
    const id = {};
    this.#apply(compilationStarted.of(id));
    return (...diagnostics: CompileDiagnostic[]) => {
      this.#apply(compilationFinished.of({ id, diagnostics }));
    };
  }

  /** Replaces the first `old` in the text. */
  edit(old: string, insert: string) {
    const from = this.state.doc.toString().indexOf(old);
    assert.notEqual(from, -1);
    this.state = this.state.update({ changes: { from, to: from + old.length, insert } }).state;
  }

  /** Inserts before the first `text`. */
  insert(before: string, insert: string) {
    const from = this.state.doc.toString().indexOf(before);
    assert.notEqual(from, -1);
    this.state = this.state.update({ changes: { from, insert } }).state;
  }

  /** The severity, message and text of each mark. */
  shown() {
    return shownMarks(this.state)
      .toSorted((a, b) => a.from - b.from)
      .map(({ from, to, severity, message }) => [severity, message, this.state.sliceDoc(from, to)]);
  }

  #apply(effect: StateEffect<unknown>) {
    this.state = this.state.update({ effects: effect }).state;
  }
}

const TEXT = "one: foo\ntwo: bar\nthree\n";
const FOO = ["warning", "Undefined: foo", "foo"];
const BAR = ["warning", "Undefined: bar", "bar"];
const COMPILED_FOO = ["error", "Unknown: foo", "foo"];
const COMPILED_LINE = ["error", "Unknown: foo", "one: foo"];

void describe("marks", () => {
  void describe("of the live check", () => {
    void it("move with the text until the next check", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"), live(2, "bar"));
      assert.deepEqual(session.shown(), [FOO, BAR]);
      session.edit("one", "\nmore than one");
      assert.deepEqual(session.shown(), [FOO, BAR]);
      session.check()(live(3, "bar"));
      assert.deepEqual(session.shown(), [BAR]);
    });

    void it("go with their text", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"), live(2, "bar"));
      session.edit("foo", "");
      assert.deepEqual(session.shown(), [BAR]);
    });

    void it("aren't replaced by the check of an earlier text", () => {
      const session = new Session(TEXT);
      const early = session.check();
      session.edit("three", "four");
      assert.equal(isChecked(session.state), false);
      session.check()(live(2, "bar"));
      early(live(1, "foo"));
      assert.deepEqual(session.shown(), [BAR]);
      assert.equal(isChecked(session.state), true);
    });

    void it("stay when a check fails, which is marked until one doesn't", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"));
      session.edit("three", "four");
      session.check()(null);
      const [failure, ...rest] = session.shown();
      assert.match(failure?.[1] ?? "", /failed/);
      assert.deepEqual(rest, [FOO]);
      session.edit("four", "five");
      session.check()();
      assert.deepEqual(session.shown(), []);
    });
  });

  void describe("of compiling", () => {
    void it("stay through edits, also of their text, until the next compilation", () => {
      const session = new Session(TEXT);
      session.check()();
      session.compile()(redefined(1), redefined(3));
      session.insert("one", "\nmore than ");
      session.edit("three", "thirty");
      session.check()();
      assert.deepEqual(session.shown(), [
        ["error", "Redefined", "one: foo"],
        ["error", "Redefined", "thirty"],
      ]);
      const finish = session.compile();
      assert.equal(session.shown().length, 2);
      finish(redefined(4));
      assert.deepEqual(session.shown(), [["error", "Redefined", "thirty"]]);
    });

    void it("go with their text", () => {
      const session = new Session(TEXT);
      session.compile()(redefined(1), redefined(2));
      session.edit("one: foo\n", "");
      assert.deepEqual(session.shown(), [["error", "Redefined", "two: bar"]]);
    });

    void it("move through the edits made meanwhile", () => {
      const session = new Session(TEXT);
      session.check()();
      const finish = session.compile();
      session.insert("one", "zero\n");
      session.edit("two: bar\n", "");
      session.edit("three", "3");
      finish(redefined(1), redefined(2), redefined(3));
      assert.deepEqual(session.shown(), [
        ["error", "Redefined", "one: foo"],
        ["error", "Redefined", "3"],
      ]);
    });

    void it("are of the latest compilation, whichever finishes first", () => {
      const session = new Session(TEXT);
      session.check()();
      const first = session.compile();
      const second = session.compile();
      first(redefined(1));
      assert.deepEqual(session.shown(), []);
      second(redefined(3));
      first(redefined(1));
      assert.deepEqual(session.shown(), [["error", "Redefined", "three"]]);
    });

    void it("are only of what has a place, and stay within the text", () => {
      const session = new Session(TEXT);
      session.compile()(
        { severity: "error", message: "Nowhere" },
        { severity: "error", message: "Beyond", from: { line: 9, column: 9 } },
        {
          severity: "error",
          message: "Backwards",
          from: { line: 2, column: 3 },
          to: { line: 1, column: 0 },
        },
      );
      assert.deepEqual(session.shown(), [
        ["error", "Backwards", "one: foo\ntwo"],
        ["error", "Beyond", ""],
      ]);
    });
  });

  void describe("of a problem both find", () => {
    void it("are one, where the live check tells and as compiling says", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"), live(2, "bar"));
      session.compile()(undefinedAt(1, "foo"));
      assert.deepEqual(session.shown(), [COMPILED_FOO, BAR]);
    });

    void it("are matched by message without a code, and only on the same line", () => {
      const session = new Session(TEXT);
      const message = "Undefined: foo";
      session.check()(live(1, "foo"));
      session.compile()(
        { severity: "error", message, from: { line: 1, column: 0 } },
        { severity: "error", message, from: { line: 2, column: 0 } },
      );
      assert.deepEqual(session.shown(), [
        ["error", message, "foo"],
        ["error", message, "two: bar"],
      ]);
    });

    void it("stay as compiling says while checks find it, then go", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"));
      session.compile()(undefinedAt(1, "foo"));
      session.edit("one", "\n1");
      session.check()(live(2, "foo", 3));
      assert.deepEqual(session.shown(), [COMPILED_FOO]);
      session.edit("foo", "baz");
      session.check()();
      assert.deepEqual(session.shown(), []);
    });

    void it("stay when a check fails", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"));
      session.compile()(undefinedAt(1, "foo"));
      session.edit("three", "four");
      session.check()(null);
      assert.deepEqual(session.shown().slice(1), [COMPILED_FOO]);
    });

    void it("don't come back if fixed while compiling", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"), live(2, "bar"));
      const finish = session.compile();
      session.edit("foo", "baz");
      session.check()(live(2, "bar"));
      finish(undefinedAt(1, "foo"), undefinedAt(2, "bar"));
      assert.deepEqual(session.shown(), [["error", "Unknown: bar", "bar"]]);
    });

    void it("lose what the last compilation said if the next doesn't", () => {
      const session = new Session(TEXT);
      session.check()(live(1, "foo"));
      session.compile()(undefinedAt(1, "foo"));
      session.compile()();
      assert.deepEqual(session.shown(), [FOO]);
    });

    void it("become one when a later check finds what only compiling did", () => {
      const session = new Session(TEXT);
      session.check()();
      session.compile()(undefinedAt(1, "foo"));
      assert.deepEqual(session.shown(), [COMPILED_LINE]);
      session.edit("three", "four");
      session.check()(live(1, "foo"));
      assert.deepEqual(session.shown(), [COMPILED_FOO]);
    });
  });

  void describe("if compiling starts before its text is checked", () => {
    void it("show what compiling found, then join", () => {
      const session = new Session(TEXT);
      const check = session.check();
      session.compile()(undefinedAt(1, "foo"));
      assert.deepEqual(session.shown(), [COMPILED_LINE]);
      check(live(1, "foo"));
      assert.deepEqual(session.shown(), [COMPILED_FOO]);
    });

    void it("use that check, although the text has changed since", () => {
      const session = new Session(TEXT);
      const check = session.check();
      const finish = session.compile();
      session.edit("one", "\none");
      check(live(1, "foo"), live(2, "bar"));
      assert.deepEqual(session.shown(), [FOO, BAR]);
      finish(undefinedAt(1, "foo"));
      assert.deepEqual(session.shown(), [COMPILED_FOO, BAR]);
    });

    void it("drop what has been fixed once that check tells", () => {
      const session = new Session(TEXT);
      const early = session.check();
      const finish = session.compile();
      session.edit("foo", "baz");
      session.check()();
      finish(undefinedAt(1, "foo"), redefined(3));
      assert.equal(session.shown().length, 2);
      early(live(1, "foo"));
      assert.deepEqual(session.shown(), [["error", "Redefined", "three"]]);
    });

    void it("keep what compiling found if that check fails", () => {
      const session = new Session(TEXT);
      const check = session.check();
      const finish = session.compile();
      session.edit("three", "four");
      check(null);
      finish(undefinedAt(1, "foo"));
      assert.deepEqual(session.shown(), [COMPILED_LINE]);
    });
  });

  void it("stay in the text, each problem once, whatever the order of events", () => {
    const line = fc.integer({ min: 1, max: 4 });
    const name = fc.constantFrom("foo", "bar");
    const event = fc.oneof(
      fc.record({ type: fc.constantFrom("check", "compile") }),
      fc.record({
        type: fc.constant("finish"),
        at: fc.nat(),
        found: fc.array(fc.tuple(line, name)),
      }),
      fc.record({
        type: fc.constant("edit"),
        from: fc.nat(),
        size: fc.nat(9),
        text: fc.constantFrom("", "x", "\n"),
      }),
    );
    fc.assert(
      fc.property(fc.array(event, { maxLength: 30 }), (events) => {
        const session = new Session(TEXT);
        const pending: ((found: [number, string][]) => void)[] = [];
        for (const event of events) {
          if ("at" in event) {
            if (pending.length > 0) pending.splice(event.at % pending.length, 1)[0]?.(event.found);
          } else if ("from" in event) {
            const { length } = session.state.doc;
            const from = event.from % (length + 1);
            const changes = { from, to: Math.min(from + event.size, length), insert: event.text };
            session.state = session.state.update({ changes }).state;
          } else if (event.type === "check") {
            const finish = session.check();
            pending.push((found) => {
              finish(...found.map(([line, name]) => live(line, name)));
            });
          } else {
            const finish = session.compile();
            pending.push((found) => {
              finish(...found.map(([line, name]) => undefinedAt(line, name)));
            });
          }
          const shown = shownMarks(session.state);
          for (const { from, to } of shown)
            assert.ok(from >= 0 && from <= to && to <= session.state.doc.length);
          const keys = shown.map(({ from, message }) => `${String(from)} ${message}`);
          assert.equal(new Set(keys).size, keys.length);
        }
      }),
    );
  });
});
