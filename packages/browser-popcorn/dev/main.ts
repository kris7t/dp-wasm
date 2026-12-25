/** A page with the editor, which runs the public tests of the Fibonacci example. */
import { BrowserRunner, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
import { openEditor } from "@dp-wasm/browser/editor";
import { elixir } from "@dp-wasm/browser-popcorn/editor";

const source = `defmodule Solution do
  @doc "The nth Fibonacci number."
  def fib(n) do
    n
  end

  def greet(name) do
    IO.puts("Hello, #{name}!")
  end
end
`;

const parent = document.getElementById("editor") as HTMLDivElement;
const run = document.getElementById("run") as HTMLButtonElement;
const results = document.getElementById("results") as HTMLPreElement;

const [sandbox, fib] = await Promise.all([
  loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), { language: true }),
  loadGradingPackage(new URL("/fib/manifest.json", location.href)),
]);
const runner = new BrowserRunner({ sandbox });
const editor = openEditor({ parent, source, language: elixir, runner });

async function runTests() {
  run.disabled = true;
  results.textContent = "Running…";
  try {
    const result = await editor.grade(fib, "submission");
    results.textContent = JSON.stringify(result, null, 2);
  } catch (error) {
    results.textContent = String(error);
  } finally {
    run.disabled = false;
  }
}

run.addEventListener("click", () => void runTests());
await editor.ready;
run.disabled = false;
results.textContent = "Ready.";
