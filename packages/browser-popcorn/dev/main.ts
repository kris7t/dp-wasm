/** The page, as an LMS's would be: keeps the text, and shows results. */
import { BrowserGrader, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
import { openEditor } from "@dp-wasm/browser/editor";
import { elixir } from "@dp-wasm/browser-popcorn/editor";

const SAVED = "dp-wasm-dev-source";
const TEMPLATE = `defmodule Solution do
  @doc "The nth Fibonacci number."
  def fib(n) do
    n
  end

  def greet(name) do
    IO.puts("Hello, #{name}!")
  end
end
`;

const find = (id: string) => {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`no #${id}`);
  return found;
};
const run = find("run") as HTMLButtonElement;
const results = find("results");
// One domain for all VMs.
const bootstrap = `${location.protocol}//{id}.vm.localhost:${location.port}/dp-wasm/bootstrap.html`;

const [sandbox, assignment] = await Promise.all([
  loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), { language: true }),
  loadGradingPackage(new URL("/test-packages/elixir/fib/manifest.json", location.href)),
]);
const grader = new BrowserGrader({ sandbox, bootstrap });
const editor = openEditor({
  parent: find("editor"),
  source: localStorage.getItem(SAVED) ?? TEMPLATE,
  language: elixir,
  sandbox,
  bootstrap,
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
      const result = await grader.grade(assignment, "submission", editor.source());
      results.textContent = JSON.stringify(result, null, 2);
    } catch (error) {
      results.textContent = String(error);
    } finally {
      run.disabled = false;
    }
  })();
});
