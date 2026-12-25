/**
 * The editor's language support, on the pinned Wasm engine as cooked. What
 * needs the manual is skipped without it (`npm run build:manual`).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import {
  Completions,
  Diagnostics,
  FormattedSource,
  Hover,
  type LanguageDiagnostic,
  type LanguageRequest,
  messagePortChannel,
  RpcPeer,
} from "@dp-wasm/core";
import { answerLanguage, serveSwiplWorker } from "@dp-wasm/runtime-swipl";

import { StudentCompile } from "../src/worker-protocol.ts";
import { bootOptions, data, installLibrary, MiB, runtime, wasm } from "./vm-harness.ts";

const hasManual = existsSync(new URL("../dist/manual.qlf", import.meta.url));
const needsManual = { skip: hasManual ? false : "no manual" };

const BROKEN = {
  "a missing period": "mid(X) :- before(X)",
  "a trailing comma": "mid(X) :- before(X),",
  "an open call": "mid(X) :- before(",
  "an open list": "mid(X) :- member(X, [a,",
};

void describe("language support", () => {
  let ask: (request: LanguageRequest) => unknown;
  const output: string[] = [];

  async function boot(manual: boolean) {
    const vm = await runtime.boot(initialize, bootOptions(256 * MiB, output, output));
    if (manual) await installLibrary(vm.module, "manual");
    await installLibrary(vm.module, "language");
    vm.module.FS.mkdirTree("/submission");
    return (request: LanguageRequest) => {
      const reply = answerLanguage(vm.bridge, request);
      assert.ok(reply.ok, JSON.stringify(reply));
      return reply.value;
    };
  }

  before(async () => {
    ask = await boot(hasManual);
  });

  /** Asks at the `|` in the source. */
  function at(marked: string) {
    const [start, end] = marked.split("|");
    assert.ok(start !== undefined && end !== undefined);
    const lines = start.split("\n");
    return { source: start + end, line: lines.length, column: lines.at(-1)?.length ?? 0 };
  }
  const complete = (marked: string) => Completions.parse(ask({ op: "complete", ...at(marked) }));
  const details = (marked: string) => complete(marked).map(({ detail }) => detail);
  const hover = (marked: string) => Hover.parse(ask({ op: "hover", ...at(marked) }));
  const check = (source: string) =>
    Diagnostics.parse(ask({ op: "check", source, fileName: "solution.pl", epoch: 1 }));
  /** The text a diagnostic marks. */
  function marks(source: string, { from, to }: LanguageDiagnostic) {
    assert.equal(from.line, to?.line);
    return source.split("\n")[from.line - 1]?.slice(from.column, to?.column);
  }

  void describe("completion", () => {
    for (const [what, clause] of Object.entries(BROKEN)) {
      void it(`finds predicates around ${what}`, () => {
        const source = `helper_one(1).\n${clause}\nskipped(1).\nhelper_two(1, 2).\n`;
        assert.deepEqual(details(`${source}x :- help|`), ["helper_one/1", "helper_two/2"]);
      });
    }

    void it("offers built-in and library predicates with their documentation", needsManual, () => {
      const [atomLength] = complete("x :- atom_len|");
      assert.equal(atomLength?.label, "atom_length");
      assert.equal(atomLength.detail, "atom_length(+Atom, -Length)");
      assert.match(atomLength.doc, /^True if Atom is an atom of Length characters\./);
      assert.ok(details("x :- fold|").includes("foldl(:Goal, ?List, +V0, -V)"));
      assert.ok(details("x(Y) :- Y is sq|").includes("sqrt(+Expr)"));
    });

    void it("offers what a library exports only once it is imported", needsManual, () => {
      assert.deepEqual(details("x :- labeli|"), []);
      assert.deepEqual(details(":- use_module(library(clpfd)).\nx :- labeli|"), [
        "labeling(+Options, +Vars)",
      ]);
    });

    void it("offers the source's own first, in place of the library's", needsManual, () => {
      const source = "% append(As, Bs, Cs): mine\nappend(a, b, c).\nx :- appen|";
      const found = complete(source);
      assert.equal(found[0]?.detail, "append(As, Bs, Cs)");
      assert.equal(found[0].doc, "mine");
      assert.equal(found.filter(({ detail }) => detail.startsWith("append(?List1,")).length, 0);
      assert.ok(found.some(({ detail }) => detail === "append(+ListOfLists, ?List)"));
    });

    void it("leaves variables to the editor, and internals out", () => {
      assert.deepEqual(complete("x(Value) :- Val|"), []);
      assert.ok(complete("x :- |").every(({ label }) => /^\p{L}/u.test(label)));
    });
  });

  void describe("hover", () => {
    void it("shows the comment above the student's predicate, as it is", () => {
      const found = hover(
        "%! fib(+N, -F) is det.\n%\n%  The <b>Nth</b> number.\nfib(0, 0).\nx :- fi|b(1, _).",
      );
      assert.deepEqual(found, {
        from: { line: 5, column: 5 },
        to: { line: 5, column: 8 },
        items: [
          {
            title: "fib(+N, -F) is det",
            kind: "predicate",
            specs: [],
            doc: "The <b>Nth</b> number.",
          },
        ],
      });
      const block = hover("/* Doubles.\n * Twice. */\ntwice(1, 2).\nx :- |twice(_, _).");
      assert.equal(block?.items[0]?.title, "twice/2");
      assert.equal(block.items[0].doc, "Doubles.\nTwice.");
    });

    void it("shows the manual for each arity, and the library", needsManual, () => {
      const found = hover("x :- fol|dl(p, [], 0, _).");
      assert.equal(found?.items[0]?.title, "foldl(:Goal, ?List, +V0, -V)");
      assert.deepEqual(found.items[0].specs, ["library(apply)"]);
      assert.equal(found.items.length, 4);
    });

    void it("shows the documentation of the predicate's own library", needsManual, () => {
      const title = (library: string, goal: string) => {
        const found = hover(`:- use_module(library(${library})).\nx :- |${goal}.`);
        return [found?.items[0]?.title, found?.items[0]?.specs[0], found?.items[0]?.doc !== ""];
      };
      // The manual has another in a section that isn't on a library.
      assert.deepEqual(title("prolog_debug", "spy(_)"), [
        "spy(:Spec)",
        "library(prolog_debug)",
        true,
      ]);
      // It has no section on `clpr`, and `hide/1` only in one on another library.
      assert.deepEqual(title("clpr", "sup(_, _)"), [
        "sup(+Expression, -Sup)",
        "library(clpr)",
        true,
      ]);
      assert.deepEqual(title("dialect/tau/dom", "hide(_)"), ["hide/1", "library(dom)", false]);
    });

    void it("shows the manual for grammar rules and functions", needsManual, () => {
      const digits = hover(":- use_module(library(dcg/basics)).\nx --> dig|its(_).");
      assert.equal(digits?.items[0]?.title, "digits(?Chars)//");
      assert.equal(hover("x(Y) :- Y is sq|rt(2).")?.items[0]?.title, "sqrt(+Expr)");
    });

    void it("shows operators", needsManual, () => {
      const found = hover("x(L) :- a =|.. L.");
      assert.deepEqual(found?.from, { line: 1, column: 10 });
      assert.equal(found.items[0]?.title, "?Term =.. ?List");
    });

    void it("counts columns in UTF-16 code units", () => {
      const found = hover("x :- atom_length('😀', 1), ato|m(a).");
      assert.deepEqual(found?.from, { line: 1, column: 27 });
      assert.deepEqual(found.to, { line: 1, column: 31 });
    });

    void it("tells nothing of variables, unknown names and white space", () => {
      assert.equal(hover("x(Va|r) :- true."), null);
      assert.equal(hover("x :- nosu|ch."), null);
      assert.equal(hover("x :- true.  |  "), null);
      assert.equal(hover("|"), null);
    });
  });

  void it("does without the manual", async () => {
    const ask = await boot(false);
    const found = Completions.parse(ask({ op: "complete", ...at("foo(1).\nx :- fold|") }));
    assert.ok(found.some(({ detail, doc }) => detail === "foldl/4" && doc === ""));
    const shown = Hover.parse(ask({ op: "hover", ...at("x :- atom_l|ength(a, _).") }));
    assert.deepEqual(
      shown?.items.map(({ title }) => title),
      ["atom_length/2"],
    );
    const source = "%! p(+X) is det.\np(1).\nx :- p(1), nosuch.\n";
    const [own] = Completions.parse(ask({ op: "complete", source, line: 3, column: 6 }));
    assert.equal(own?.detail, "p(+X) is det");
    const problems = Diagnostics.parse(
      ask({ op: "check", source, fileName: "solution.pl", epoch: 1 }),
    );
    assert.equal(problems.length, 1);
  });

  void describe("formatting", () => {
    const format = (source: string) => FormattedSource.parse(ask({ op: "format", source }));

    void it("indents bodies, and spaces arguments and operators", () => {
      const source =
        "fib(0,0).\nfib(N,F):-N>1,\nN1 is N-1,   N2 is N-2, % both\n" +
        "      fib(N1,F1),fib(N2,F2),\n  F is F1+F2.\n\n\nmax(X,Y,Z):-(X>=Y->Z=X;Z=Y).\n";
      const formatted =
        "fib(0, 0).\nfib(N, F) :- N > 1,\n    N1 is N-1, N2 is N-2, % both\n" +
        "    fib(N1, F1), fib(N2, F2),\n    F is F1+F2.\n\n\nmax(X, Y, Z) :- (X >= Y -> Z = X ; Z = Y).\n";
      assert.equal(format(source), formatted);
      assert.equal(format(formatted), formatted);
    });

    // As it is in lsp_server, the formatter leaves out clauses it can't read.
    void it("knows the operators of the source and its libraries", () => {
      const source = ":- use_module(library(clpfd)).\np(X) :-\n  X ins 0..9,\n    X#\\=1.\n";
      assert.equal(
        format(source),
        ":- use_module(library(clpfd)).\np(X) :-\n    X ins 0..9,\n    X #\\= 1.\n",
      );
      const own = ":- op(700, xfx, likes).\nmary likes wine.\n";
      assert.equal(format(own), own);
    });

    void it("doesn't keep the operators for other sources", () => {
      assert.throws(() => format("mary likes wine.\n"), /Operator expected/);
    });

    void it("refuses source with a syntax error, as a whole", () => {
      assert.throws(() => format("a(1,2).\nb(X Y).\nc(1,2).\n"), /Operator expected/);
      assert.throws(() => format("a(1,2).\nb('x"), /syntax/i);
    });

    void it("keeps literals, comments and signs as written", () => {
      const source =
        "/* A box\n   of text */\n\n                /*******\n                * Part *\n                *******/\n\n" +
        ":- dynamic seen/1, 'odd name'/2.\na(\"tab\\t, \\x41\\\", 'it''s', 0'a, 0' , `co`, 0xff, 1.0e3).\n" +
        "b(X) :- X = -1, Y = - 1, \\+ X = Y, print({a, b}), c:d([1, 2|_]). % árvíz 😀\n" +
        'f(a).    % aligned\nfoo(b).  % too\ns --> "x", [y], {t}, !.\n';
      assert.equal(format(source), source);
    });

    void it("formats an empty source", () => {
      assert.equal(format("").trim(), "");
    });
  });

  void describe("diagnostics", () => {
    void it("finds nothing wrong with good code", () => {
      const source =
        ":- use_module(library(clpfd)).\n:- dynamic seen/1.\n" +
        "f(Xs, S) :- maplist(g(1), Xs), sum(Xs, #=, S), seen(S), \\+ seen(1), foldl(h, Xs, 0, _).\n" +
        "g(A, B) :- A #< B, format('~w', [A]).\nh(X, Y, Z) :- Z is X + max(Y, 1).\ns --> [a], s.\n";
      assert.deepEqual(check(source), []);
    });

    void it("marks each syntax error, and goes on", () => {
      const found = check("a(X Y).\nb(1).\nc(1, .\n");
      assert.deepEqual(
        found.map(({ severity, from }) => [severity, from.line]),
        [
          ["error", 1],
          ["error", 3],
        ],
      );
      assert.match(found[0]?.message ?? "", /Operator expected/);
    });

    void it("marks singleton variables and undefined predicates", () => {
      const source = "f(X, Y) :-\n    g(X),\n    maplist(h(1), [a]).\n";
      const found = check(source);
      assert.deepEqual(
        found.map((diagnostic) => [diagnostic.message, marks(source, diagnostic)]),
        [
          ["Singleton variable: Y", "Y"],
          ["Undefined predicate: g/1", "g"],
          ["Undefined predicate: h/2", "h"],
        ],
      );
    });

    void it("doesn't call a predicate undefined because its clause doesn't parse", () => {
      const found = check("f(1) :- g(1).\ng(X Y).\n");
      assert.deepEqual(
        found.map(({ severity }) => severity),
        ["error"],
      );
    });

    void it("tells of missing libraries", () => {
      const [found] = check("a.\n:- use_module(library(nosuch)).\n");
      assert.equal(found?.from.line, 2);
      assert.match(found.message, /nosuch/);
    });

    void it("codes what is undefined or missing as the compiler does", async () => {
      const source = [
        ":- use_module(library(nosuch)).",
        ":- use_module(library(lists), [nosuch/7]).",
        ":- include(nosuch).",
        ":- nosuch(1).",
        ":- 'odd name'.",
      ].join("\n");
      const { module, bridge } = await runtime.boot(initialize, bootOptions(64 * MiB));
      await installLibrary(module, "student_bridge");
      module.FS.writeFile("/solution.pl", source);
      const compiled = StudentCompile.parse(
        JSON.parse(
          new TextDecoder().decode(
            bridge.compileSubmission(new TextEncoder().encode("/solution.pl"), MiB),
          ),
        ),
      );
      const codes = (diagnostics: readonly { code?: string | undefined }[]) =>
        new Set(diagnostics.map(({ code }) => code));
      const expected = [
        "missing library(nosuch)",
        "undefined nosuch/7",
        "missing nosuch",
        "undefined nosuch/1",
        "undefined 'odd name'/0",
      ];
      assert.ok(compiled[0] === "error");
      assert.deepEqual(codes(compiled[1]), new Set(expected));
      assert.deepEqual(codes(check(source)), new Set(expected));
    });

    void it("ends once cancelled, wherever it is, and goes on with the next", async () => {
      let polls = 0;
      let cancelAt = Infinity;
      const { module, bridge } = await runtime.boot(initialize, {
        ...bootOptions(256 * MiB, output, output),
        // A byte at a time, as the worker gives them.
        stdin: () => (++polls === cancelAt ? 10 : null),
      });
      await installLibrary(module, "language");
      module.FS.mkdirTree("/submission");
      const answer = (source: string) =>
        answerLanguage(bridge, { op: "check", source, fileName: "solution.pl", epoch: 1 });
      const source = (clauses: number) =>
        ":- use_module(library(clpfd)).\n:- op(700, xfx, ===>).\n:- if(true).\n" +
        Array.from({ length: clauses }, (_, i) => `p${String(i)}(X, Y) :- X #> 1, q(Y).\n`).join(
          "",
        );
      const next = "a ===> b.\nc(X) :- d.\n";
      const expected = answer(next);
      assert.ok(expected.ok);
      polls = 0;
      assert.ok(answer(source(20)).ok);
      const most = polls;
      assert.ok(most > 2);
      for (cancelAt = 1; cancelAt <= most; cancelAt++) {
        polls = 0;
        // Not the same as the last, which the VM keeps.
        assert.equal(answer(source(20 + cancelAt)).ok, false);
        assert.ok(polls <= cancelAt + 2);
        assert.deepEqual(answer(next), expected);
      }
    });

    void it("doesn't start a check that is cancelled already", async () => {
      const { port1, port2 } = new MessageChannel();
      const peer = new RpcPeer(messagePortChannel(port1), { maxIncomingRequests: 0 });
      peer.onEvent("output", () => undefined);
      const read = (path: string) => readFile(new URL(path, import.meta.url));
      try {
        serveSwiplWorker(port2, initialize);
        const limits = { outputBytes: MiB, payloadBytes: 1, artifactBytes: 1 };
        await peer.request("boot", {
          options: { role: "student", memoryBytes: 256 * MiB, ...limits },
          assets: {
            wasm,
            data,
            runtime: await read("../dist/language.qlf"),
            language: { manual: null },
          },
        });
        const request = { op: "check", source: "a.\n", fileName: "solution.pl", epoch: 1 };
        const cancelled = new Int32Array(new SharedArrayBuffer(4));
        const done = { ok: true, value: [] };
        assert.deepEqual(await peer.request("language", { request, cancelled }), done);
        Atomics.store(cancelled, 0, 1);
        assert.deepEqual(await peer.request("language", { request, cancelled }), {
          ok: false,
          error: "The check was cancelled.",
        });
        assert.deepEqual(await peer.request("language", { request }), done);
      } finally {
        peer.close();
        port2.close();
      }
    });

    void it("runs none of the code", () => {
      output.length = 0;
      const source =
        ":- repeat, fail.\n:- if((repeat, fail)).\na.\n:- endif.\n" +
        ":- initialization((repeat, fail)).\n" +
        "user:term_expansion(_, _) :- repeat, fail.\ngoal_expansion(_, _) :- repeat, fail.\nb :- a.\n";
      check(source);
      check(":- write(user_error, ran), nl(user_error).\n");
      assert.equal(output.join("").includes("ran"), false);
      assert.deepEqual(check("a.\n"), []);
    });
  });
});
