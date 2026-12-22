/**
 * Writing what the runner loads as static files (see `src/files.ts`): the
 * sandbox files and grading packages. Without Vite, so that `dp-grade`
 * can write grading packages where only the built runner is installed.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

import type { CompiledGraderData } from "@dp-wasm/core";
import {
  BOOTSTRAP_PATH,
  bootstrapDocument,
  type FileRef,
  GRADING_PACKAGE_FORMAT,
  type GradingPackage,
  type GradingPackageManifest,
  SANDBOX_FORMAT,
  type SandboxManifest,
} from "@dp-wasm/browser";

/** A file the sandboxes are given. */
export interface SandboxFile {
  type: string;
  bytes: Uint8Array;
}

/**
 * A browser runtime, as the runner is built with it: the module whose
 * default export is its `BrowserRuntime`, built into the host worker, and
 * the files its VMs need, by path in the sandbox.
 */
export interface BrowserRuntimeBuild {
  /** Its id, as assignments name it. */
  id: string;
  /** A module specifier, resolved from this package with the `source` condition. */
  module: string;
  /**
   * Other modules its VMs start, e.g. as workers, by name: each is built
   * into `sandbox/<name>.js` (see `runtimeEntryUrl`).
   */
  entries?: Readonly<Record<string, string>>;
  files(): Promise<Iterable<[path: string, file: SandboxFile]>>;
  /**
   * The module whose default export is its language in the editor (see
   * `EditorLanguage`); the editor shows plain text without.
   */
  editor?: string;
  /**
   * The files of the VM that answers the editor's requests, if there is one.
   * Graders don't depend on them, so its fingerprint doesn't cover them.
   */
  languageFiles?(): Promise<Iterable<[path: string, file: SandboxFile]>>;
  /** The extensions of its compiled graders' files in grading packages. */
  graderFiles: GraderFileTypes;
}

/** The extensions of a runtime's compiled graders' files, e.g. `.beam`. */
export interface GraderFileTypes {
  artifact: string;
  module: string;
}

/** Media types by extension, for runtimes listing their files. */
export const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".tar": "application/x-tar",
});

/**
 * What the page must send: cross-origin isolation, since runtimes may need
 * `SharedArrayBuffer` (Popcorn does).
 */
export const ISOLATION_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
});

/**
 * What the bootstrap document must be sent with at bootstrap URLs (see
 * `src/bootstrap.ts`), so that a cross-origin isolated page may embed it,
 * and the frame is isolated too, revalidated on every load, since the
 * runner refuses one of another version. It needs no CSP: it installs its
 * own.
 */
export const BOOTSTRAP_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "Cache-Control": "no-cache",
});

/** The bytes' SHA-256 digest, as Subresource Integrity writes it. */
export function integrity(bytes: Uint8Array): string {
  return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

/**
 * The digest of a runtime's files, paths included, which pins a grader
 * compiled by it to the runtime: a grading package runs only in a runner
 * with the same files.
 */
export async function runtimeFingerprint(runtime: BrowserRuntimeBuild): Promise<string> {
  return fingerprintOf(await runtime.files());
}

function fingerprintOf(files: Iterable<[path: string, file: SandboxFile]>): string {
  const listing = [...files]
    .map(([path, { bytes }]): [string, string] => [path, integrity(bytes)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return integrity(new TextEncoder().encode(JSON.stringify(listing)));
}

/** Files named by their content, each stored once. */
export class StaticFiles {
  readonly #files = new Map<string, Uint8Array>();

  /** Adds `bytes`, unless stored already, as a file with `extension`. */
  add(bytes: Uint8Array, extension: string): FileRef {
    const digest = createHash("sha256").update(bytes).digest("hex");
    const url = `files/${digest.slice(0, 32)}${extension}`;
    if (!this.#files.has(url)) this.#files.set(url, bytes);
    return { url, integrity: integrity(bytes), size: bytes.byteLength };
  }

  /** Adds `bytes` as the file at `path`, outside `files/`, which isn't named by its content. */
  put(path: string, bytes: Uint8Array): void {
    this.#files.set(path, bytes);
  }

  get(url: string): Uint8Array | undefined {
    return this.#files.get(url);
  }

  entries(): IterableIterator<[url: string, bytes: Uint8Array]> {
    return this.#files.entries();
  }
}

/** A static directory: its manifest, and the files it lists. */
export interface StaticDirectory<M> {
  manifest: M;
  files: StaticFiles;
}

/**
 * The sandbox files as a static directory: `files` by path in the sandbox,
 * and the runtimes among them, each with the paths of its files; the paths
 * of those only `language` intelligence needs; and the bootstrap document,
 * for bootstrap URLs.
 */
export function sandboxDirectory(
  files: ReadonlyMap<string, SandboxFile>,
  runtimes: readonly { id: string; paths: readonly string[] }[],
  language: ReadonlySet<string> = new Set(),
): StaticDirectory<SandboxManifest> {
  const stored = new StaticFiles();
  stored.put(BOOTSTRAP_PATH, new TextEncoder().encode(bootstrapDocument()));
  const manifest: SandboxManifest = {
    format: SANDBOX_FORMAT,
    runtimes: runtimes.map(({ id, paths }) => ({
      id,
      fingerprint: fingerprintOf(paths.map((path) => [path, sandboxFile(files, path)])),
    })),
    files: [...files].map(([path, { type, bytes }]) => ({
      path,
      type,
      ...stored.add(bytes, extname(path)),
      ...(language.has(path) && { language: true as const }),
    })),
  };
  return { manifest, files: stored };
}

function sandboxFile(files: ReadonlyMap<string, SandboxFile>, path: string): SandboxFile {
  const file = files.get(path);
  if (file === undefined) throw new Error(`no sandbox file ${path}`);
  return file;
}

/** A grading package as a static directory (see `src/grading-package.ts`). */
export function gradingPackageDirectory(
  assignment: GradingPackage,
  types: GraderFileTypes,
): StaticDirectory<GradingPackageManifest> {
  const stored = new StaticFiles();
  const manifest: GradingPackageManifest = {
    format: GRADING_PACKAGE_FORMAT,
    runtime: assignment.runtime,
    submission: assignment.submission,
    limits: assignment.limits,
    isolation: assignment.isolation,
    graders: assignment.graders.map(
      ({ name, artifact, modules, tests, minScore }: CompiledGraderData) => ({
        name,
        artifact: stored.add(artifact, types.artifact),
        ...(modules && { modules: modules.map((module) => stored.add(module, types.module)) }),
        tests,
        ...(minScore && { minScore }),
      }),
    ),
  };
  return { manifest, files: stored };
}

/** Writes a grading package to `dir` (see {@link writeStaticDirectory}). */
export async function writeGradingPackage(
  dir: string,
  assignment: GradingPackage,
  types: GraderFileTypes,
): Promise<void> {
  await writeStaticDirectory(dir, gradingPackageDirectory(assignment, types));
}

const gzipped = promisify(gzip);
const brotli = promisify(brotliCompress);

/**
 * Writes `directory` to `dir`: `manifest.json`, and the files it lists
 * under `files/`, each with gzip and Brotli copies (`.gz`, `.br`) where
 * those are smaller, for static servers to send as they are, instead of
 * compressing them for each request. Replaces `dir` as a whole once
 * written, if it is a static directory too (it has a manifest), so that
 * the server never serves a manifest with files missing.
 */
export async function writeStaticDirectory(
  dir: string,
  directory: StaticDirectory<unknown>,
): Promise<void> {
  const parent = dirname(dir);
  await mkdir(parent, { recursive: true });
  const written = await mkdtemp(join(parent, `.${basename(dir)}-`));
  try {
    await mkdir(join(written, "files"));
    const manifest = new TextEncoder().encode(`${JSON.stringify(directory.manifest)}\n`);
    await Promise.all(
      [["manifest.json", manifest] as const, ...directory.files.entries()].map(([path, bytes]) =>
        writeCompressed(join(written, path), bytes),
      ),
    );
    await replace(dir, written);
  } catch (error) {
    await rm(written, { recursive: true, force: true });
    throw error;
  }
}

async function writeCompressed(path: string, bytes: Uint8Array): Promise<void> {
  const [gz, br] = await Promise.all([
    gzipped(bytes, { level: constants.Z_BEST_COMPRESSION }),
    brotli(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
      },
    }),
  ]);
  await writeFile(path, bytes);
  if (gz.byteLength < bytes.byteLength) await writeFile(`${path}.gz`, gz);
  if (br.byteLength < bytes.byteLength) await writeFile(`${path}.br`, br);
}

/** Moves `written` to `dir`, replacing it if it is a static directory. */
async function replace(dir: string, written: string): Promise<void> {
  try {
    // Replaces an empty directory too.
    await rename(written, dir);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
  const manifest = await stat(join(dir, "manifest.json")).catch(() => undefined);
  if (!manifest?.isFile()) {
    throw new Error(`${dir} is in the way: it isn't empty, and has no manifest.json`);
  }
  const old = `${written}.old`;
  await rename(dir, old);
  await rename(written, dir);
  await rm(old, { recursive: true, force: true });
}
