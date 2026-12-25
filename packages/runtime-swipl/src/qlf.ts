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

/** What is compiled to a QLF of its own, with all it imports: the source in `prolog/`. */
const ENTRIES = {
  student_bridge: "lib/grading/student_bridge",
  grader: "lib/grading/grader",
  language: "lib/language/language",
  manual: "vendor/manual/manual",
};
export type Entry = keyof typeof ENTRIES;

/** Where VMs have the sources and QLFs of `prolog/`, as they are there. */
const ROOT = "/dp";

function qlfPath(entry: Entry): string {
  return `${ROOT}/${ENTRIES[entry]}.qlf`;
}

/** The directory that `library(grader)` is in. */
export const GRADER_LIBRARY = directory(qlfPath("grader"));

function directory(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}

/** Puts a QLF where it was compiled, and returns its path. */
export function installQlf(fs: SwiplWorkerModule["FS"], entry: Entry, qlf: Uint8Array): string {
  const path = qlfPath(entry);
  fs.mkdirTree(directory(path));
  writeBuildFile(fs, path, qlf);
  return path;
}

/**
 * Compiles an entry from the sources in `prolog/`, named by their paths there.
 * Start with a fresh VM per role so include(user) sees every local dependency.
 */
export async function cookRuntime(
  runtime: SwiplWasm,
  initialize: SwiplFactory<SwiplWorkerModule>,
  entry: Entry,
  library: readonly SourceFile[],
): Promise<Uint8Array> {
  const diagnostics: string[] = [];
  const { module, flushOutput } = await runtime.boot(initialize, {
    memoryBytes: 64 * 1024 * 1024,
    stdout: (text) => diagnostics.push(text),
    stderr: (text) => diagnostics.push(text),
  });
  for (const { fileName, source } of library) {
    // Keep grader as the top-level module for use_module(library(grader)).
    const dependencies =
      fileName === `${ENTRIES.grader}.pl`
        ? [
            "",
            ":- use_module(grader_compiler, []).",
            ":- use_module(grader_cases, []).",
            ":- use_module(grader_validator, []).",
            "",
          ].join("\n")
        : "";
    const path = `${ROOT}/${fileName}`;
    module.FS.mkdirTree(directory(path));
    writeBuildFile(module.FS, path, source + dependencies);
  }
  const result = module.prolog.call(
    `qcompile('${ROOT}/${ENTRIES[entry]}.pl', [include(user), imports([])]).`,
  );
  flushOutput();
  if (result !== true || diagnostics.length) {
    throw new Error("Could not compile " + entry + ".qlf: " + diagnostics.join(""));
  }
  return module.FS.readFile(qlfPath(entry));
}
