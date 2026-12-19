import type { SourceFile } from "@dp-wasm/core";
import type { SwiplFactory, SwiplWasm, SwiplWorkerModule } from "./wasm.ts";

/** SWI records source modification times in QLFs. Emscripten assigns the
 * current wall time on each write, even for identical in-memory files. */
export function writeBuildFile(
  fs: SwiplWorkerModule["FS"],
  path: string,
  contents: string | Uint8Array,
) {
  fs.writeFile(path, contents);
  fs.utime(path, 0, 0);
}

/** Start with a fresh VM per role so include(user) sees every local dependency. */
export async function cookRuntime(
  runtime: SwiplWasm,
  initialize: SwiplFactory<SwiplWorkerModule>,
  entry: "student_bridge" | "grader",
  library: readonly SourceFile[],
): Promise<Uint8Array> {
  const diagnostics: string[] = [];
  const { module, flushOutput } = await runtime.boot(initialize, {
    memoryBytes: 64 * 1024 * 1024,
    stdout: (text) => diagnostics.push(text),
    stderr: (text) => diagnostics.push(text),
  });
  module.FS.mkdirTree("/dp");
  for (const { fileName, source } of library) {
    // Keep grader as the top-level module for use_module(library(grader)).
    const dependencies =
      fileName === "grader.pl"
        ? [
            "",
            ":- use_module(grader_compiler, []).",
            ":- use_module(grader_cases, []).",
            ":- use_module(grader_validator, []).",
            "",
          ].join("\n")
        : "";
    writeBuildFile(module.FS, "/dp/" + fileName, source + dependencies);
  }
  const path = "/dp/" + entry;
  const result = module.prolog.call("qcompile('" + path + ".pl', [include(user), imports([])]).");
  flushOutput();
  if (result !== true || diagnostics.length) {
    throw new Error("Could not compile " + entry + ".qlf: " + diagnostics.join(""));
  }
  return module.FS.readFile(path + ".qlf");
}
