/**
 * Which files a batch grades, and what identifies each in the results: its
 * path as given (or as found under a directory or by a pattern that was
 * given), so that submissions with the same name in different directories,
 * e.g. one directory per student, stay apart; and reading them.
 */
import { constants, glob, open, readdir, realpath, stat } from "node:fs/promises";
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
 * doesn't exist or is neither a directory nor a regular file (e.g. a FIFO,
 * which {@link readSubmission} would also refuse, but only once the batch has
 * started), a pattern that matches nothing, and a file that is reached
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
    const info = await stat(path);
    if (info.isDirectory()) {
      const entries = await readdir(path, { withFileTypes: true });
      files.push(
        ...entries
          .filter((entry) => entry.isFile() && extname(entry.name) === options.extension)
          .map((entry) => join(path, entry.name))
          .sort(),
      );
    } else if (info.isFile()) {
      files.push(path);
    } else {
      throw new Error(`${path} is not a regular file`);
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

/**
 * Reads at most one byte more than `maxBytes`: enough for the job to reject
 * an oversized submission without the whole file ever being read. Rejects
 * anything but a regular file, e.g. a FIFO, whose writer could stall the
 * batch before the job and its deadline start: {@link submissionFiles}
 * refuses those, but the path may have been replaced since.
 */
export async function readSubmission(file: string, maxBytes: number): Promise<string> {
  // Opening a FIFO waits for a writer, and a terminal could become the
  // controlling one; neither flag changes how a regular file is read.
  const { O_RDONLY, O_NONBLOCK, O_NOCTTY } = constants;
  const handle = await open(file, O_RDONLY | O_NONBLOCK | O_NOCTTY);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buffer.toString("utf8", 0, length);
  } finally {
    await handle.close();
  }
}
