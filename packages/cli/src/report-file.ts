/**
 * The file `-o` writes the results to. They are for teachers only, so only
 * the user running dp-grade may read the file, whatever the umask or the
 * mode of a file it replaces.
 */
import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { constants, type FileHandle, open, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

type State =
  /** The temporary file exists and is open. */
  | { kind: "open"; handle: FileHandle }
  /** The temporary file replaced the destination. */
  | { kind: "committed" }
  /** The temporary file was removed; the destination is untouched. */
  | { kind: "discarded" };

/**
 * A private temporary file next to the destination, created before grading
 * so that an unwritable directory fails at once rather than after the
 * batch. {@link commit} renames it over the destination, which replaces an
 * existing file (and its mode) atomically, and replaces a symbolic link
 * instead of writing where it points. Disposing of it before then removes
 * it, as does the process exiting at once (a second stop signal).
 */
export class ReportFile implements AsyncDisposable {
  readonly #path: string;
  readonly #temp: string;
  #state: State;
  readonly #removeOnExit = (): void => {
    try {
      unlinkSync(this.#temp);
    } catch {
      // Exiting anyway: nothing more to do about it.
    }
  };

  private constructor(path: string, temp: string, handle: FileHandle) {
    this.#path = path;
    this.#temp = temp;
    this.#state = { kind: "open", handle };
    process.on("exit", this.#removeOnExit);
  }

  /** Refuses a destination that exists and is not a regular file, such as `/dev/stdout`. */
  static async create(path: string): Promise<ReportFile> {
    const existing = await stat(path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (existing !== undefined && !existing.isFile()) {
      throw new Error(`${path} is not a regular file; omit -o to write the results to stdout`);
    }
    const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = constants;
    const handle = await open(temp, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
    return new ReportFile(path, temp, handle);
  }

  async commit(contents: string): Promise<void> {
    if (this.#state.kind !== "open") throw new Error(`the report was already ${this.#state.kind}`);
    const { handle } = this.#state;
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    await rename(this.#temp, this.#path);
    this.#leave({ kind: "committed" });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#state.kind !== "open") return;
    // Also after a failed commit, which may have closed it already.
    await this.#state.handle.close();
    await unlink(this.#temp);
    this.#leave({ kind: "discarded" });
  }

  #leave(state: State): void {
    this.#state = state;
    process.off("exit", this.#removeOnExit);
  }
}
