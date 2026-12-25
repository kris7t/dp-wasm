/**
 * The editor, with ElixirSense in a language VM: it
 * completes code that doesn't compile, and shows what the VM says as text.
 */
import { BrowserRunner, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
import { openEditor, type Editor } from "@dp-wasm/browser/editor";
import { elixir } from "@dp-wasm/browser-popcorn/editor";
import { afterEach, describe, expect, it } from "vitest";
import { commands } from "vitest/browser";

import type {} from "../../../browser/test/browser/commands.ts";
import type {} from "./commands.ts";

const cooked = (await commands.popcornBundleCooked()) && (await commands.languageBundleCooked());

// Nothing here compiles: the `do` blocks are open.
const UNFINISHED = `defmodule Solution do
  @doc "Adds <img src=x> two"
  def helper_one(x, y), do: x + y
  defp helper_two(x), do: x

  def solve(list) do
    total = Enum.sum(list)
    `;

describe.skipIf(!cooked)("editor", () => {
  let editor: Editor | undefined;
  let runner: BrowserRunner | undefined;

  afterEach(() => {
    editor?.close();
    runner?.close();
  });

  async function open(source: string, onChange?: (source: string) => void) {
    const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), {
      language: true,
    });
    runner = new BrowserRunner({ sandbox });
    editor = openEditor({
      parent: document.body,
      source,
      language: elixir,
      runner,
      ...(onChange && { onChange }),
    });
    return { editor, runner };
  }

  it("completes the student's own functions in code that doesn't compile", async () => {
    const changes: string[] = [];
    const { editor } = await open(UNFINISHED, (source) => changes.push(source));
    await commands.typeInEditor("hel", ["ControlOrMeta+End"]);
    expect(await commands.editorTexts(".cm-completionLabel")).toEqual(["helper_one", "helper_two"]);
    // CodeMirror ignores keys right after completions appear.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await commands.typeInEditor("(", ["Enter"]);
    expect(await commands.editorTexts(".cm-dp-signature")).toEqual(["helper_one(x, y)"]);
    // `(` closes itself.
    expect(editor.source()).toBe(`${UNFINISHED}helper_one()`);
    await expect.poll(() => changes.at(-1)).toBe(`${UNFINISHED}helper_one()`);
  });

  it("shows signatures only once a parenthesis or a comma is typed", async () => {
    await open(UNFINISHED);
    const shown = () =>
      [...document.body.children].some((child) =>
        child.shadowRoot?.querySelector(".cm-dp-signature"),
      );
    await commands.typeInEditor("if total", ["ControlOrMeta+End"]);
    // Longer than it takes to show.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(shown()).toBe(false);
    await commands.typeInEditor(" == helper_one(");
    await expect.poll(shown).toBe(true);
  });

  it("offers only what starts with what is typed, so that Enter leaves it alone", async () => {
    const { editor } = await open(UNFINISHED);
    await commands.typeInEditor(":", ["ControlOrMeta+End"]);
    // Has an `o` and then a `k`, too.
    expect(await commands.editorTexts(".cm-completionLabel")).toContain(":beam_block");
    await commands.typeInEditor("ok");
    // CodeMirror ignores keys right after completions change.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await commands.typeInEditor("", ["Enter"]);
    expect(editor.source()).toMatch(/:ok\n *$/);
  });

  it("completes the standard library's functions and shows their documentation", async () => {
    await open(UNFINISHED);
    await commands.typeInEditor("Enum.ma", ["ControlOrMeta+End"]);
    expect(await commands.editorTexts(".cm-completionLabel")).toContain("map");
    expect((await commands.editorTexts(".cm-completionInfo"))[0]).toMatch(/^Returns a list where/);
  });

  it("shows documentation as text", async () => {
    await open(`${UNFINISHED}helper_one(1, 2)\n  end\nend\n`);
    // Gives the VM time to boot: a hover is asked for only once.
    await commands.editorTexts(".cm-lintRange-warning, .cm-line");
    await commands.hoverInEditor("helper_one");
    const [shown] = await commands.editorTexts(".cm-tooltip .cm-dp-doc");
    expect(shown).toContain("Solution.helper_one(x, y)");
    expect(shown).toContain("Adds <img src=x> two");
  });

  it("marks syntax errors as the student types, without running the code", async () => {
    const { editor } = await open("raise 1 2\n");
    expect(await commands.editorTexts(".cm-lintRange-error")).toEqual(["2"]);
    editor.close();
    // Compiling it would fail.
    const vm = runner?.language(elixir.runtime);
    expect(await vm?.check('raise "ran"\n', elixir.fileName)).toEqual([]);
  });

  it("marks what compiling finds, once it's graded", async () => {
    const source = "defmodule Solution do\n  def f(x), do: 'a' ++ zed\nend\n";
    const { editor } = await open(source);
    // The parser's; the rest takes compiling.
    expect(await commands.editorTexts(".cm-lintRange-warning")).toEqual(["'a' ++ zed"]);
    const path = await commands.bundleExample("elixir/fib");
    const fib = await loadGradingPackage(new URL(path, location.href));
    const graded = editor.grade(fib, "submission");
    await commands.typeInEditor("# changed\n", ["ControlOrMeta+Home"]);
    expect((await graded).status).toBe("compile_error");
    expect(await commands.editorTexts(".cm-lintRange-error")).toEqual(["zed"]);
  });

  it("cancels checks, but not those kept", async () => {
    const { editor, runner } = await open("");
    // Its own checks would replace these.
    editor.close();
    const vm = runner.language(elixir.runtime);
    await vm.check("", elixir.fileName);
    const source = Array.from({ length: 50_000 }, (_, i) => `x${String(i % 100)} = [1, 2]\n`).join(
      "",
    );
    const cancelled = vm.check(source, elixir.fileName);
    vm.cancelChecks();
    expect(await cancelled).toBe(null);

    // The next replaces one, but not those kept.
    const kept = vm.check(source, elixir.fileName);
    vm.keepCheck();
    const replaced = vm.check(source, elixir.fileName);
    const last = vm.check("a = 1\n", elixir.fileName);
    expect(await replaced).toBe(null);
    expect(await kept).toEqual([]);
    expect(await last).toEqual([]);
  });

  it("shows computed documentation without running its code", async () => {
    const { runner } = await open("");
    const vm = runner.language(elixir.runtime);
    // Running it would take more memory than the VM has.
    const grow = 'Enum.reduce(1..40, "x", fn _, s -> s <> s end)';
    const source = `defmodule Solution do
  @moduledoc ${grow}
  @doc "Adds #{${grow}} two"
  def f(x), do: x
  def g, do: f(1)
end
`;
    const hover = await vm.hover(source, 5, 13);
    expect(hover?.items.map(({ doc }) => doc)).toEqual(["Adds … two"]);
  });

  it("grades what is in the editor, while it keeps completing", async () => {
    const [source, path] = await Promise.all([
      commands.exampleSubmission("elixir/fib", "good.exs"),
      commands.bundleExample("elixir/fib"),
    ]);
    const { editor } = await open(source);
    const fib = await loadGradingPackage(new URL(path, location.href));
    const graded = editor.grade(fib, "submission");
    await commands.typeInEditor("\nEnum.ma", ["ControlOrMeta+End"]);
    expect(await commands.editorTexts(".cm-completionLabel")).toContain("map");
    expect((await graded).score).toBe(2);
  });

  it("survives a submission that runs out of memory", async () => {
    const source =
      "defmodule Solution do\n  def fib(n), do: grow([n])\n  def greet(n), do: grow([n])\n" +
      "  defp grow(list), do: grow([list, list | list])\nend\n";
    const { editor, runner } = await open(source);
    // The language VM runs by now.
    await commands.typeInEditor("\nEnum.ma", ["ControlOrMeta+End"]);
    await commands.editorTexts(".cm-completionLabel");
    const path = await commands.bundleExample("elixir/fib");
    const fib = await loadGradingPackage(new URL(path, location.href));
    const result = await runner.grade(fib, "submission", source);
    expect(result.status).toBe("graded");
    expect(result.score).toBe(0);
    await commands.typeInEditor("p", ["Escape"]);
    expect(await commands.editorTexts(".cm-completionLabel")).toEqual([
      "map",
      "map_every",
      "map_intersperse",
      "map_join",
      "map_reduce",
    ]);
    expect(editor.source()).toBe(`${source}\nEnum.map`);
  });

  it("gives the last change when closed, however short ago", async () => {
    const changes: string[] = [];
    const { editor } = await open(UNFINISHED, (source) => changes.push(source));
    await commands.typeInEditor("help", ["ControlOrMeta+End"]);
    editor.close();
    expect(changes.at(-1)).toBe(`${UNFINISHED}help`);
  });
});
