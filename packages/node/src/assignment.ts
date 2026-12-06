import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import { type GraderSource, type JobSpec, memoryProblem, type SourceFile } from "@dp-wasm/core";
import { type AssignmentManifest, ManifestError, parseAssignmentManifest } from "@dp-wasm/protocol";

import { RUNTIMES } from "./runtimes.ts";

export interface Assignment {
  dir: string;
  manifest: AssignmentManifest;
  graders: GraderSource[];
}

export interface LoadAssignmentOptions {
  /**
   * Names of the graders to run, in order; their tests make up the score.
   * Defaults to all graders, in the order of the manifest.
   */
  graders?: readonly string[];
}

/**
 * Reads `assignment.json` and the grader scripts it lists from `dir`. Its
 * runtime must be one host processes run, and its limits ones the runtime
 * enforces as they are.
 */
export async function loadAssignment(
  dir: string,
  options: LoadAssignmentOptions = {},
): Promise<Assignment> {
  const root = resolve(dir);
  const manifest = parseAssignmentManifest(
    JSON.parse(await readFile(join(root, "assignment.json"), "utf8")) as unknown,
  );
  checkRuntime(manifest);
  const specs = selectGraders(manifest, options.graders);
  const graders = await Promise.all(
    specs.map(async (grader) => {
      const script = await readSourceFile(root, grader.file, grader.name);
      const include = await Promise.all(
        grader.include.map((file) => readSourceFile(root, file, grader.name)),
      );
      const compileOnly = await Promise.all(
        grader.compileOnly.map((file) => readSourceFile(root, file, grader.name)),
      );
      checkListedOnce(grader.name, [script, ...compileOnly, ...include]);
      return {
        kind: "source" as const,
        name: grader.name,
        ...script,
        include,
        compileOnly,
        ...(grader.minScore === undefined ? {} : { minScore: grader.minScore }),
      };
    }),
  );
  return { dir: root, manifest, graders };
}

function checkRuntime(manifest: AssignmentManifest): void {
  const runtime = RUNTIMES.find((r) => r.id === manifest.runtime);
  if (runtime === undefined) {
    const known = RUNTIMES.map((r) => r.id).join(", ");
    throw new ManifestError(`unknown runtime: ${manifest.runtime} (dp-wasm has: ${known})`);
  }
  const { memoryBytes, graderMemoryBytes } = manifest.limits;
  const memory: readonly [field: string, bytes: number][] = [
    ["limits.memory", memoryBytes],
    ["limits.graderMemory", graderMemoryBytes],
  ];
  const problems = memory.flatMap(([field, bytes]) => {
    const problem = memoryProblem(runtime, bytes);
    return problem === undefined ? [] : [`${field}: ${problem}`];
  });
  if (problems.length > 0) throw new ManifestError(problems.join("\n"));
}

/**
 * Refuses a file a grader would compile twice, e.g. listed for all graders
 * and for the grader too: compiled again, its modules would be redefined.
 */
function checkListedOnce(grader: string, files: readonly SourceFile[]): void {
  const seen = new Set<string>();
  for (const { fileName } of files) {
    if (seen.has(fileName)) {
      throw new ManifestError(
        `grader ${grader}: ${fileName} is listed more than once (in its file, include and ` +
          "compileOnly, and those for all graders)",
      );
    }
    seen.add(fileName);
  }
}

/** Reads a file of the assignment; its name in diagnostics is its relative path. */
async function readSourceFile(root: string, file: string, grader: string): Promise<SourceFile> {
  const path = resolve(root, file);
  const fileName = relative(root, path);
  if (fileName.startsWith("..") || isAbsolute(fileName)) {
    throw new Error(`grader ${grader}: ${file} is outside the assignment directory`);
  }
  return { fileName, source: await readFile(path, "utf8") };
}

function selectGraders(
  manifest: AssignmentManifest,
  names: readonly string[] | undefined,
): AssignmentManifest["graders"] {
  if (names === undefined) return manifest.graders;
  if (names.length === 0) throw new Error("select at least one grader");
  if (new Set(names).size !== names.length) throw new Error("graders are selected more than once");
  return names.map((name) => {
    const grader = manifest.graders.find((g) => g.name === name);
    if (grader === undefined) {
      const known = manifest.graders.map((g) => g.name).join(", ");
      throw new Error(`unknown grader: ${name} (the assignment has: ${known})`);
    }
    return grader;
  });
}

/** The job grading `source` (a submission) for `assignment`. */
export function jobSpec(
  assignment: Assignment,
  submission: string,
  source: string,
): JobSpec<GraderSource> {
  const { manifest } = assignment;
  return {
    submission,
    source,
    fileName: manifest.submission.fileName,
    maxBytes: manifest.submission.maxBytes,
    runtime: manifest.runtime,
    limits: manifest.limits,
    isolation: manifest.isolation,
    graders: assignment.graders,
  };
}
