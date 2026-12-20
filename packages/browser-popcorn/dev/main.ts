/**
 * The development page: opens a runner and leaves it to the console. Bundle
 * an assignment into `dev/public/` first, which Vite serves at the root:
 *
 *   npm run grade -- examples/elixir/fib --bundle packages/browser-popcorn/dev/public/fib
 *
 * then grade a submission's source with `await dpWasm.grade("/fib/", "fib.exs", source)`.
 */
import {
  BrowserGrader,
  type GradingPackage,
  loadGradingPackage,
  loadSandboxAssets,
} from "@dp-wasm/browser";

const status = document.getElementById("status");
const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href));
const grader = await BrowserGrader.open({ sandbox });
if (status) status.textContent = "Ready.";

const packages = new Map<string, Promise<GradingPackage>>();

Object.assign(globalThis, {
  dpWasm: {
    /** Grades `source` with the grading package under `path`, loaded once. */
    async grade(path: string, submission: string, source: string) {
      const url = new URL("manifest.json", new URL(path, location.href)).href;
      let assignment = packages.get(url);
      if (assignment === undefined) {
        assignment = loadGradingPackage(new URL(url));
        packages.set(url, assignment);
      }
      return grader.grade(await assignment, submission, source);
    },
  },
});
