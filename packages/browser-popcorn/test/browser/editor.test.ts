/**
 * The editor in the workbench's frame, with ElixirSense in a language VM: it
 * completes code that doesn't compile, and shows what the VM says as text.
 */
import { BrowserGrader, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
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

const pattern = (name: string) =>
  `${location.protocol}//{id}.${name}.localhost:${location.port}/dp-wasm/bootstrap.html`;

describe.skipIf(!cooked)("editor", () => {
  let grader: BrowserGrader | undefined;

  afterEach(() => {
    grader?.close();
  });

  async function open(source: string, onChange?: (source: string) => void) {
    const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), {
      language: true,
    });
    grader = await BrowserGrader.open({
      sandbox,
      bootstrap: {
        workbench: pattern("workbench"),
        student: pattern("vm"),
        grader: pattern("vm"),
        language: pattern("vm"),
      },
    });
    const editor = await grader.openEditor({
      runtime: "popcorn",
      source,
      ...(onChange && { onChange }),
    });
    return { grader, editor };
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
    expect(await editor.source()).toBe(`${UNFINISHED}helper_one()`);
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
    const { grader, editor } = await open(source);
    const fib = await loadGradingPackage(new URL(path, location.href));
    const result = await grader.grade(fib, "submission", await editor.source());
    expect(result.score).toBe(2);
    expect(await editor.source()).toBe(source);
  });

  it("runs the workbench and each VM in processes of their own", async () => {
    await open(UNFINISHED);
    await commands.typeInEditor("hel", ["Control+End"]);
    await commands.editorTexts(".cm-completionLabel");
    const frames = (await commands.outOfProcessFrames()).map(
      (url) => new URL(url).hostname.split(".")[1],
    );
    expect(frames.sort()).toEqual(["vm", "workbench"]);
  });
});
