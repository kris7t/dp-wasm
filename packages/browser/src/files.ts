/**
 * The files the runner loads, as the server provides them: static files
 * under a directory with a `manifest.json` that lists them (see
 * `build/static-files.ts`). Each file is named by its content, so the
 * server may cache it forever, and fetched with its integrity checked. The
 * page fetches them from its own origin, so the server needs no CORS
 * headers for them.
 *
 * The sandbox files (see `sandbox.ts`) are the runner's own entry modules
 * and the files of the browser runtimes it was built with, the same for
 * all assignments; grading packages (see `grading-package.ts`) hold an
 * assignment's compiled public graders.
 */
import * as z from "zod";

import { type SandboxFiles, sandboxUrl } from "./sandbox.ts";

/** The runner's entry modules, by path. */
export const ENTRIES = Object.freeze({
  workbench: "sandbox/workbench.js",
  editor: "sandbox/editor.js",
  hostFrame: "sandbox/host-frame.js",
  hostWorker: "sandbox/host-worker.js",
});

/** A relative path without `.` or `..` segments, so it stays under its base. */
export const FilePath = z
  .string()
  .regex(/^[\w.-]+(\/[\w.-]+)*$/)
  .refine((path) => path.split("/").every((segment) => segment !== "." && segment !== ".."), {
    error: "a file's path may not have `.` or `..` segments",
  });

/** A SHA-256 digest, as Subresource Integrity writes it. */
export const Integrity = z.string().regex(/^sha256-[A-Za-z0-9+/]{43}=$/);

/** A file of a directory, relative to its manifest. */
export const FileRef = z.strictObject({
  url: FilePath,
  integrity: Integrity,
  size: z.int().nonnegative(),
});
export type FileRef = z.infer<typeof FileRef>;

/**
 * A runtime, and the digest of its files (see `runtimeFingerprint`), which
 * pins a compiled grader to the runtime that compiled it.
 */
export const RuntimeRef = z.strictObject({ id: z.string().min(1), fingerprint: Integrity });
export type RuntimeRef = z.infer<typeof RuntimeRef>;

export const SANDBOX_FORMAT = "dp-wasm-sandbox/1";

/** The sandbox files' manifest: each file by its path in the sandbox. */
export const SandboxManifest = z.strictObject({
  format: z.literal(SANDBOX_FORMAT),
  runtimes: z.array(RuntimeRef),
  files: z.array(
    FileRef.extend({
      path: FilePath,
      type: z.string(),
      /** Only the editor's language intelligence needs it. */
      language: z.literal(true).optional(),
    }),
  ),
});
export type SandboxManifest = z.infer<typeof SandboxManifest>;

/** The sandbox files, and the runtimes they hold. */
export interface SandboxAssets {
  readonly files: SandboxFiles;
  /** Each runtime's fingerprint, by its id. */
  readonly runtimes: ReadonlyMap<string, string>;
}

/**
 * Fetches the sandbox files' manifest at `url`, and the files it lists; those
 * for the editor's language intelligence, which are large, only if asked to.
 */
export async function loadSandboxAssets(
  url: URL,
  options: { language?: boolean } = {},
): Promise<SandboxAssets> {
  const manifest = SandboxManifest.parse(await (await fetched(url)).json());
  const files = await Promise.all(
    manifest.files
      .filter((file) => file.language !== true || options.language === true)
      .map(async (file) => {
        const bytes = await fetchFile(url, file);
        return [sandboxUrl(file.path), new Blob([bytes], { type: file.type })] as const;
      }),
  );
  return {
    files: new Map(files),
    runtimes: new Map(manifest.runtimes.map(({ id, fingerprint }) => [id, fingerprint])),
  };
}

/** Fetches a file listed by the manifest at `manifest`, checking its integrity. */
export async function fetchFile(manifest: URL, file: FileRef): Promise<ArrayBuffer> {
  const response = await fetched(new URL(file.url, manifest), file.integrity);
  return response.arrayBuffer();
}

export async function fetched(url: URL, integrity?: string): Promise<Response> {
  const response = await fetch(url, integrity === undefined ? {} : { integrity });
  if (!response.ok) throw new Error(`couldn't fetch ${url.href}: ${String(response.status)}`);
  return response;
}
