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

  it("formats with the shortcut, unless the code has a syntax error", async () => {
    const { editor } = await open("a(X,Y):-X=Y.\nb(1,2).\n");
    // The VM runs by then.
    await runner?.language(prolog.runtime).check("", prolog.fileName);
    await commands.typeInEditor("", ["Shift+Alt+F"]);
    await expect.poll(() => editor.source()).toBe("a(X, Y) :- X = Y.\nb(1, 2).\n");
    const vm = runner?.language(prolog.runtime);
    expect(await vm?.format("a(1,2).\nb(X Y).\n")).toBe(null);
  });

  it("marks what only compiling finds, until the next change", async () => {
    const source = "fib(0, Unused).\natom_length(a, b).\n";
    const { editor, runner } = await open(source);
    expect(await commands.editorTexts(".cm-lintRange-warning")).toEqual(["Unused"]);
    const path = await commands.bundleExample(EXAMPLE);
    const fib = await loadGradingPackage(new URL(path, location.href));
    const { status, compile } = await runner.grade(fib, "submission", source);
    expect(status).toBe("compile_error");
    editor.showDiagnostics("other text", compile.diagnostics);
    editor.showDiagnostics(source, compile.diagnostics);
    expect(await commands.editorTexts(".cm-lintRange-error")).toEqual(["atom_length(a, b)."]);
    // Both find this one.
    expect(await commands.editorTexts(".cm-lintRange-warning")).toEqual(["Unused"]);
    await commands.typeInEditor("% changed", ["ControlOrMeta+End"]);
    const marked = () =>
      [...document.body.children].some((child) =>
        child.shadowRoot?.querySelector(".cm-lintRange-error"),
      );
    await expect.poll(marked, { timeout: 10_000 }).toBe(false);
  });

  it("grades what is in the editor", async () => {
    const [source, path] = await Promise.all([
      commands.exampleSubmission(EXAMPLE, "good.pl"),
      commands.bundleExample(EXAMPLE),
    ]);
    const { editor, runner } = await open(source);
    const fib = await loadGradingPackage(new URL(path, location.href));
    expect((await runner.grade(fib, "submission", editor.source())).score).toBe(5);
  });
});
