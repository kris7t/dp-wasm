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

  it("marks compile errors, and answers again after code that loops while compiling", async () => {
    await open("defmodule Solution do\n  def f(x), do: x + zed\nend\n");
    expect(await commands.editorTexts(".cm-lintRange-error")).toEqual(["zed"]);
    const looping = "for _ <- Stream.cycle([1]), do: :ok";
    await commands.typeInEditor(looping, ["ControlOrMeta+a"]);
    // The whole line, once compiling gave up.
    await expect
      .poll(() => commands.editorTexts(".cm-lintRange-error"), { timeout: 20_000 })
      .toEqual([looping]);
    await commands.typeInEditor("", ["Enter"]);
    await commands.typeInEditor("Enum.ma");
    expect(await commands.editorTexts(".cm-completionLabel")).toContain("map");
  });

  it("grades what is in the editor, while it keeps completing", async () => {
    const [source, path] = await Promise.all([
      commands.exampleSubmission("elixir/fib", "good.exs"),
      commands.bundleExample("elixir/fib"),
    ]);
    const { editor, runner } = await open(source);
    const fib = await loadGradingPackage(new URL(path, location.href));
    const graded = runner.grade(fib, "submission", editor.source());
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
