/**
 * The page, as an LMS's would be: keeps the text, and shows results. For
 * Elixir, or Prolog with `?language=prolog`.
 */
import { BrowserRunner, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
import { openEditor } from "@dp-wasm/browser/editor";
import { elixir } from "@dp-wasm/browser-popcorn/editor";
import { prolog } from "@dp-wasm/browser-swipl/editor";

const ELIXIR = `defmodule Solution do
  @doc "The nth Fibonacci number."
  def fib(n) do
    n
  end

  def greet(name) do
    IO.puts("Hello, #{name}!")
  end
end
`;
const PROLOG = `%! fib(+N, -F) is semidet.
%  F is the Nth Fibonacci number.
fib(N, F) :-
    F = N.
`;

const { name, language, template } =
  new URLSearchParams(location.search).get("language") === "prolog"
    ? { name: "prolog", language: prolog, template: PROLOG }
    : { name: "elixir", language: elixir, template: ELIXIR };
const SAVED = `dp-wasm-dev-source-${name}`;

const find = (id: string) => {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`no #${id}`);
  return found;
};
const run = find("run") as HTMLButtonElement;
const results = find("results");

const [sandbox, assignment] = await Promise.all([
  loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), { language: true }),
  loadGradingPackage(new URL(`/test-packages/${name}/fib/manifest.json`, location.href)),
]);
const runner = new BrowserRunner({ sandbox });
const editor = openEditor({
  parent: find("editor"),
  source: localStorage.getItem(SAVED) ?? template,
  language,
  runner,
  onChange: (source) => {
    localStorage.setItem(SAVED, source);
  },
});
results.textContent = "Ready.";
run.disabled = false;
run.addEventListener("click", () => {
  void (async () => {
    run.disabled = true;
    results.textContent = "Running…";
    try {
      const compilation = editor.startCompilation();
      const result = await runner.grade(assignment, "submission", compilation.source);
      if (result.status !== "infrastructure_error") compilation.finish(result.compile.diagnostics);
      results.textContent = JSON.stringify(result, null, 2);
    } catch (error) {
      results.textContent = String(error);
    } finally {
      run.disabled = false;
    }
  })();
});
