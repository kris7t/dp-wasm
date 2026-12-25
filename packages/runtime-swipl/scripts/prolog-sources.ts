import { readdir, readFile } from "node:fs/promises";

import type { SourceFile } from "@dp-wasm/core";

const prolog = new URL("../prolog/", import.meta.url);

/**
 * The Prolog sources in directories of `prolog/`, and in those in them, named
 * by their paths in `prolog/`.
 */
export async function prologSources(dirs: readonly string[]): Promise<SourceFile[]> {
  const names = await Promise.all(
    dirs.map(async (dir) =>
      (await readdir(new URL(`${dir}/`, prolog), { recursive: true }))
        .filter((name) => name.endsWith(".pl"))
        .map((name) => `${dir}/${name.replaceAll("\\", "/")}`)
        .sort(),
    ),
  );
  return Promise.all(
    names.flat().map(async (fileName) => ({
      fileName,
      source: await readFile(new URL(fileName, prolog), "utf8"),
    })),
  );
}
