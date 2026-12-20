/**
 * `dp-grade --bundle`: an assignment's public graders, compiled, as a
 * grading package for the in-browser runner (see `@dp-wasm/browser`).
 */
import { type CompiledGrader, compiledGraderData } from "@dp-wasm/core";
import {
  type BrowserRuntimeBuild,
  runtimeFingerprint,
  writeGradingPackage,
} from "@dp-wasm/browser/build";
import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";
import { swiplBrowserRuntime } from "@dp-wasm/browser-swipl/build";
import type { AssignmentManifest, Isolation } from "@dp-wasm/model";

/** The runtimes the in-browser runner is built with (`npm run build:sandbox`). */
export const BROWSER_RUNTIMES: readonly BrowserRuntimeBuild[] = [
  popcornBrowserRuntime(),
  swiplBrowserRuntime(),
];

/**
 * The graders to bundle: those `selected`, or else all public ones, in the
 * manifest's order. Only public graders may be shipped to browsers.
 */
export function bundledGraders(
  manifest: AssignmentManifest,
  selected: readonly string[] | undefined,
): string[] {
  if (selected === undefined) {
    const names = manifest.graders.filter((g) => g.visibility === "public").map((g) => g.name);
    if (names.length === 0) throw new Error("the assignment has no public graders to bundle");
    return names;
  }
  const hidden = manifest.graders.filter(
    (g) => selected.includes(g.name) && g.visibility !== "public",
  );
  if (hidden.length > 0) {
    const names = hidden.map((g) => g.name).join(", ");
    throw new Error(`only public graders may be bundled, not ${names}`);
  }
  return [...selected];
}

/** The browser build of `runtime`, or why there is none. */
export function browserRuntime(runtime: string): BrowserRuntimeBuild {
  const found = BROWSER_RUNTIMES.find((r) => r.id === runtime);
  if (found === undefined) {
    const known = BROWSER_RUNTIMES.map((r) => r.id).join(", ");
    throw new Error(`the in-browser runner has no ${runtime} runtime (it has: ${known})`);
  }
  return found;
}

/**
 * Writes `graders`, compiled for `manifest` by `runtime`, to `dir` as a
 * grading package, pinned to the runtime's files.
 */
export async function writeBundle(
  dir: string,
  manifest: AssignmentManifest,
  runtime: BrowserRuntimeBuild,
  graders: readonly CompiledGrader[],
  isolation: Isolation,
): Promise<void> {
  await writeGradingPackage(
    dir,
    {
      runtime: { id: runtime.id, fingerprint: await runtimeFingerprint(runtime) },
      submission: manifest.submission,
      limits: manifest.limits,
      isolation,
      graders: graders.map(compiledGraderData),
    },
    runtime.graderFiles,
  );
}
