/**
 * Which files a batch grades, and what identifies each in the results: its
 * path as given (or as found under a directory or by a pattern that was
 * given), so that submissions with the same name in different directories,
 * e.g. one directory per student, stay apart.
 */
import { glob, readdir, realpath, stat } from "node:fs/promises";
import { extname, join } from "node:path";

export interface SubmissionInputs {
  /** Files, or directories whose files with `extension` are submissions. */
  inputs: string[];
  /** The extension of submissions found in directories. */
  extension: string;
  /**
   * Whether inputs are glob patterns, expanded here rather than by the
   * shell (e.g. to stay below the limit on the length of a command line):
   * each match counts as if it had been given.
   */
  glob?: boolean;
}

/**
 * The submission files for some inputs, in order: files as given, then a
 * directory's files with the extension, sorted. Rejects an input that
 * doesn't exist, a pattern that matches nothing, and a file that is reached
 * twice (also through different paths, e.g. a symbolic link), whose results
 * couldn't be told apart.
 */
export async function submissionFiles(options: SubmissionInputs): Promise<string[]> {
  const paths: string[] = [];
  for (const input of options.inputs) {
    if (options.glob !== true) {
      paths.push(input);
      continue;
    }
    const matches: string[] = [];
    for await (const match of glob(input)) matches.push(match);
    matches.sort();
    if (matches.length === 0) throw new Error(`nothing matches ${input}`);
    paths.push(...matches);
  }

  const files: string[] = [];
  for (const path of paths) {
    if ((await stat(path)).isDirectory()) {
      const entries = await readdir(path, { withFileTypes: true });
      files.push(
        ...entries
          .filter((entry) => entry.isFile() && extname(entry.name) === options.extension)
          .map((entry) => join(path, entry.name))
          .sort(),
      );
    } else {
      files.push(path);
    }
  }

  const seen = new Map<string, string>();
  for (const file of files) {
    const real = await realpath(file);
    const earlier = seen.get(real);
    if (earlier !== undefined) {
      throw new Error(
        earlier === file
          ? `${file} is given twice`
          : `${earlier} and ${file} are the same submission`,
      );
    }
    seen.set(real, file);
  }
  return files;
}
