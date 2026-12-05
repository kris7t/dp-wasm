import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import type { GraderSource, JobSpec } from "@dp-wasm/core";
import { type AssignmentManifest, parseAssignmentManifest } from "@dp-wasm/protocol";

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

/** Reads `assignment.json` and the grader scripts it lists from `dir`. */
export async function loadAssignment(
  dir: string,
  options: LoadAssignmentOptions = {},
): Promise<Assignment> {
  const root = resolve(dir);
  const manifest = parseAssignmentManifest(
    JSON.parse(await readFile(join(root, "assignment.json"), "utf8")) as unknown,
  );
  const specs = selectGraders(manifest, options.graders);
  const graders = await Promise.all(
    specs.map(async (grader) => {
      const path = resolve(root, grader.file);
      const rel = relative(root, path);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        throw new Error(
          `grader ${grader.name}: ${grader.file} is outside the assignment directory`,
        );
      }
      return { name: grader.name, fileName: basename(path), source: await readFile(path, "utf8") };
    }),
  );
  return { dir: root, manifest, graders };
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
export function jobSpec(assignment: Assignment, submission: string, source: string): JobSpec {
  const { manifest } = assignment;
  return {
    submission,
    source,
    fileName: manifest.submission.fileName,
    maxBytes: manifest.submission.maxBytes,
    runtime: manifest.runtime,
    limits: manifest.limits,
    graders: assignment.graders,
  };
}
