/**
 * The editor, with ElixirSense in a language VM: it
 * completes code that doesn't compile, and shows what the VM says as text.
 */
import { BrowserGrader, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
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

const bootstrap = `${location.protocol}//{id}.vm.localhost:${location.port}/dp-wasm/bootstrap.html`;

describe.skipIf(!cooked)("editor", () => {
  let editor: Editor | undefined;

  afterEach(() => {
    editor?.close();
  });

  async function open(source: string, onChange?: (source: string) => void) {
    const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), {
      language: true,
    });
    editor = openEditor({
      parent: document.body,
      source,
      language: elixir,
      sandbox,
      bootstrap,
      ...(onChange && { onChange }),
    });
    return { editor, sandbox };
  }

  it("completes the student's own functions in code that doesn't compile", async () => {
    const changes: string[] = [];
    const { editor } = await open(UNFINISHED, (source) => changes.push(source));
    await commands.typeInEditor("hel", ["Control+End"]);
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
    await commands.typeInEditor("Enum.ma", ["Control+End"]);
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
    await commands.typeInEditor(looping, ["Control+a"]);
    // The whole line, once compiling gave up.
    await expect
      .poll(() => commands.editorTexts(".cm-lintRange-error"), { timeout: 20_000 })
      .toEqual([looping]);
    await commands.typeInEditor("", ["Enter"]);
    await commands.typeInEditor("Enum.ma");
    expect(await commands.editorTexts(".cm-completionLabel")).toContain("map");
  });

  it("grades what is in the editor", async () => {
    const [source, path] = await Promise.all([
      commands.exampleSubmission("elixir/fib", "good.exs"),
      commands.bundleExample("elixir/fib"),
    ]);
    const { editor, sandbox } = await open(source);
    const grader = new BrowserGrader({ sandbox, bootstrap });
    const fib = await loadGradingPackage(new URL(path, location.href));
    const result = await grader.grade(fib, "submission", editor.source());
    grader.close();
    expect(result.score).toBe(2);
    expect(editor.source()).toBe(source);
  });

  it("runs the language VM in a process of its own, and stops it when closed", async () => {
    const changes: string[] = [];
    const { editor } = await open(UNFINISHED, (source) => changes.push(source));
    await commands.typeInEditor("hel", ["Control+End"]);
    await commands.editorTexts(".cm-completionLabel");
    const [frame, ...others] = await commands.outOfProcessFrames();
    expect(others).toEqual([]);
    expect(new URL(frame ?? "").hostname).toMatch(/^[0-9a-f]{20}\.vm\.localhost$/);
    await commands.typeInEditor("p");
    editor.close();
    // The last change too, however short ago.
    expect(changes.at(-1)).toBe(`${UNFINISHED}help`);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
  });
});
