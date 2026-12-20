/**
 * The grading packages the tests bundle (see `commands.ts`), and serving
 * them under `/test-packages/` (see `vitest.config.ts`).
 */
import { mkdtemp, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FilePath } from "@dp-wasm/browser";

/** Where `bundleExample` writes grading packages, served under `/test-packages/`. */
export const packages = mkdtemp(join(tmpdir(), "dp-wasm-test-packages-"));

/** Serves the grading packages `bundleExample` wrote. */
export async function servePackages(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
): Promise<void> {
  const path = FilePath.safeParse(new URL(req.url ?? "/", "http://localhost").pathname.slice(1));
  const bytes = path.success
    ? await readFile(join(await packages, path.data)).catch(() => undefined)
    : undefined;
  if (bytes === undefined) {
    next();
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.end(bytes);
}
