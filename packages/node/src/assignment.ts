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
  /** Only load public graders (as for a pre-submission check). */
  publicOnly?: boolean;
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
  const specs = manifest.graders.filter(
    (g) => !(options.publicOnly ?? false) || g.visibility === "public",
  );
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
