/**
 * The files the sandboxes are given (see `sandbox.ts`): the runner's own
 * entry modules and the files of the browser runtimes it was built with,
 * listed by a manifest the server provides (see `build/vite-plugin.ts`).
 * The page fetches them from its own origin, so the server needs no CORS
 * headers for them.
 */
import * as z from "zod";

import { type SandboxFiles, sandboxUrl } from "./sandbox.ts";

/** The runner's entry modules, by path. */
export const ENTRIES = Object.freeze({
  coordinator: "sandbox/coordinator.js",
  hostFrame: "sandbox/host-frame.js",
  hostWorker: "sandbox/host-worker.js",
});

const FilePath = z
  .string()
  .regex(/^[\w.-]+(\/[\w.-]+)*$/)
  .refine((path) => path.split("/").every((segment) => segment !== "." && segment !== ".."), {
    error: "a file's path may not have `.` or `..` segments",
  });

export const FileManifest = z.strictObject({
  files: z.array(z.strictObject({ path: FilePath, type: z.string() })),
});
export type FileManifest = z.infer<typeof FileManifest>;

/** Fetches the manifest at `url` and the files it lists, relative to it. */
export async function loadSandboxFiles(url: URL): Promise<SandboxFiles> {
  const manifest = FileManifest.parse(await (await fetched(url)).json());
  const files = await Promise.all(
    manifest.files.map(async ({ path, type }) => {
      const bytes = await (await fetched(new URL(path, url))).arrayBuffer();
      return [sandboxUrl(path), new Blob([bytes], { type })] as const;
    }),
  );
  return new Map(files);
}

async function fetched(url: URL): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`couldn't fetch ${url.href}: ${String(response.status)}`);
  return response;
}
