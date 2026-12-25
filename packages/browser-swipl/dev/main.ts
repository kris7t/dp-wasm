/** A page with the editor, which runs the public tests of the Fibonacci example. */
import { BrowserRunner, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";
import { openEditor } from "@dp-wasm/browser/editor";
import { prolog } from "@dp-wasm/browser-swipl/editor";

const source = `%! fib(+N, -F) is semidet.
%  F is the Nth Fibonacci number.
fib(N, F) :-
    F = N.
`;

const parent = document.getElementById("editor") as HTMLDivElement;
const run = document.getElementById("run") as HTMLButtonElement;
const results = document.getElementById("results") as HTMLPreElement;

const [sandbox, fib] = await Promise.all([
  loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), { language: true }),
  loadGradingPackage(new URL("/fib/manifest.json", location.href)),
]);
const runner = new BrowserRunner({ sandbox });
const editor = openEditor({ parent, source, language: prolog, runner });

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
