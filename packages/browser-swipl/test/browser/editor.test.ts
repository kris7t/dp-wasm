/**
 * The editor for Prolog, with the cross-referencer in a language VM. How the
 * editor shows what a VM says is tested with Popcorn.
 */
import { BrowserRunner, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
import { openEditor, type Editor } from "@dp-wasm/browser/editor";
import { prolog } from "@dp-wasm/browser-swipl/editor";
import { afterEach, describe, expect, it } from "vitest";
import { commands } from "vitest/browser";

import type {} from "../../../browser/test/browser/commands.ts";

const EXAMPLE = "prolog/fib";
const SOURCE = `%! helper_one(+N, -F) is det.
%  Adds <img src=x> two.
helper_one(N, F) :- F is N + 2.
helper_two(1).
`;

// Without `npm run build:manual`, the sandbox has no manual.
const manifest = await fetch("/dp-wasm/manifest.json").then((response) => response.text());
const hasManual = manifest.includes("manual.qlf");

describe("editor for Prolog", () => {
  let editor: Editor | undefined;
  let runner: BrowserRunner | undefined;

  afterEach(() => {
    editor?.close();
    runner?.close();
  });

  async function open(source: string) {
    const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), {
      language: true,
    });
    runner = new BrowserRunner({ sandbox });
    editor = openEditor({ parent: document.body, source, language: prolog, runner });
    return { editor, runner };
  }

  it("completes predicates and variables in a clause that isn't finished", async () => {
    const { editor } = await open(`${SOURCE}solve(Total) :- `);
    await commands.typeInEditor("hel", ["ControlOrMeta+End"]);
    expect(await commands.editorTexts(".cm-completionLabel")).toEqual(["helper_one", "helper_two"]);
    // CodeMirror ignores keys right after completions appear.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await commands.typeInEditor("(Tot", ["Enter"]);
    expect(await commands.editorTexts(".cm-completionLabel")).toEqual(["Total"]);
    expect(editor.source()).toBe(`${SOURCE}solve(Total) :- helper_one(Tot)`);
  });

  it.runIf(hasManual)("completes built-in predicates and shows the manual", async () => {
    await open(`${SOURCE}x :- `);
    await commands.typeInEditor("atom_len", ["ControlOrMeta+End"]);
    expect(await commands.editorTexts(".cm-completionLabel")).toEqual(["atom_length"]);
    expect((await commands.editorTexts(".cm-completionInfo"))[0]).toMatch(/^True if Atom is an/);
  });

  it("indents clauses as they are typed", async () => {
    const { editor } = await open("");
    const lines = [
      "sign(X, S) :-",
      "    integer(X),",
      "    (   X > (0)",
      "    ->  S = (1),",
      "        true(S)",
      "    ;   S = [0,",
      "             1]",
      "    ),",
      "    format(",
      "        S",
      "    ),",
      "    member(S, [1],",
      "           2).",
      "next(1).",
      "last(2) -->",
      "    [].",
    ];
    const typed = lines.map((line) => line.trimStart()).join("\n");
    // Enter between brackets already moves the closing one to its own line.
    // The space keeps completions from taking the arrow key.
    const [before = "", after = ""] = typed.split("S\n)");
    await commands.typeInEditor(`${before}S `);
    await commands.typeInEditor(after, ["ArrowDown", "End"]);
    expect(editor.source().replace(/ +$/gm, "")).toBe(lines.join("\n"));
  });

  it("shows comments as text", async () => {
    await open(`${SOURCE}x :- nosuch, helper_one(1, _).\n`);
    // The VM runs by then: a hover is asked for only once.
    expect(await commands.editorTexts(".cm-lintRange-warning")).toEqual(["nosuch"]);
    await commands.hoverInEditor("helper_one");
    const [shown] = await commands.editorTexts(".cm-tooltip .cm-dp-doc");
    expect(shown).toContain("helper_one(+N, -F) is det");
    expect(shown).toContain("Adds <img src=x> two.");
  });

  it("marks syntax errors, and runs none of the code", async () => {
    await open(":- repeat, fail.\na(X Y).\n");
    expect(await commands.editorTexts(".cm-lintRange-error")).not.toEqual([]);
  });

  it("answers several requests at once", async () => {
    const { runner } = await open("");
    const vm = runner.language(prolog.runtime);
    const replies = await Promise.all(
      Array.from({ length: 10 }, () => vm.complete("x :- atom_len", 1, 13)),
    );
    for (const reply of replies) expect(reply.map(({ label }) => label)).toEqual(["atom_length"]);
    expect(await vm.signature("a(", 1, 2)).toBe(null);
  });

  it("cancels checks, but not those kept", async () => {
    const { editor, runner } = await open("");
    // Its own checks would replace these.
    editor.close();
    const vm = runner.language(prolog.runtime);
    await vm.check("", prolog.fileName);
    const clauses = Array.from({ length: 20_000 }, (_, i) => `p${String(i)}(X) :- q(X, _).\n`);
    const started = performance.now();
    const check = vm.check(clauses.join(""), prolog.fileName);
    await new Promise((resolve) => setTimeout(resolve, 200));
    vm.cancelChecks();
    expect(await check).toBe(null);
    // To its end, it takes seconds.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await vm.check("a.\n", prolog.fileName)).toEqual([]);

    // The next replaces one, but not those kept.
    const source = clauses.slice(0, 1000).join("");
    const kept = vm.check(source, prolog.fileName);
    vm.keepCheck();
    const replaced = vm.check(`${source}a.\n`, prolog.fileName);
    const keptToo = vm.check(`${source}b.\n`, prolog.fileName, { keep: true });
    const last = vm.check("c.\n", prolog.fileName);
    expect(await replaced).toBe(null);
    expect(await kept).not.toBe(null);
    expect(await keptToo).not.toBe(null);
    expect(await last).toEqual([]);
  });

  it("formats with the shortcut, unless the code has a syntax error", async () => {
    const { editor } = await open("a(X,Y):-X=Y.\nb(1,2).\n");
    // The VM runs by then.
    await runner?.language(prolog.runtime).check("", prolog.fileName);
    await commands.typeInEditor("", ["Shift+Alt+F"]);
    await expect.poll(() => editor.source()).toBe("a(X, Y) :- X = Y.\nb(1, 2).\n");
    const vm = runner?.language(prolog.runtime);
    expect(await vm?.format("a(1,2).\nb(X Y).\n")).toBe(null);
  });

  it("marks what compiling finds with what the live check does", async () => {
    const source = "fib(0, Unused).\natom_length(a, b).\n:- nosuch(1).\n";
    const { editor } = await open(source);
    expect(await commands.editorTexts(".cm-lintRange-warning")).toEqual(["Unused", "nosuch"]);
    const path = await commands.bundleExample(EXAMPLE);
    const fib = await loadGradingPackage(new URL(path, location.href));
    const graded = editor.grade(fib, "submission");
    await commands.typeInEditor("% changed\n", ["ControlOrMeta+Home"]);
    expect((await graded).status).toBe("compile_error");
    // The live check finds the second, too, but not that it's an error.
    const errors = ["atom_length(a, b).", "nosuch"];
    const marked = (severity: string) =>
      [...document.body.children].flatMap((child) =>
        [...(child.shadowRoot?.querySelectorAll(`.cm-lintRange-${severity}`) ?? [])].map(
          ({ textContent }) => textContent,
        ),
      );
    expect(marked("error")).toEqual(errors);
    expect(marked("warning")).toEqual(["Unused"]);
    // Fixes one: the live check tells, and the rest stays.
    await commands.typeInEditor("nosuch(1).\n", ["ControlOrMeta+End"]);
    await expect.poll(() => marked("error"), { timeout: 10_000 }).toEqual(["atom_length(a, b)."]);
    expect(marked("warning")).toEqual(["Unused"]);
  });

  it("grades what is in the editor", async () => {
    const [source, path] = await Promise.all([
      commands.exampleSubmission(EXAMPLE, "good.pl"),
      commands.bundleExample(EXAMPLE),
    ]);
    const { editor } = await open(source);
    const fib = await loadGradingPackage(new URL(path, location.href));
    expect((await editor.grade(fib, "submission")).score).toBe(5);
  });
});
