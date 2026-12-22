/**
 * The grading packages the tests bundle (see `commands.ts`), and serving
 * them under `/test-packages/` (see `config.ts`).
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { FilePath } from "@dp-wasm/browser";

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const dpGrade = fileURLToPath(new URL("../../../cli/src/main.ts", import.meta.url));

/** An example assignment, by its path under `examples/` (such as `elixir/fib`). */
export function example(name: string): string {
  if (!/^[a-z]+\/[a-z-]+$/.test(name)) throw new Error(`not an example: ${name}`);
  return join(examples, name);
}

/**
 * Grading packages bundled ahead, by the examples' paths: `dp-grade` runs on
 * Linux, but the tests on other platforms too (see `.github/workflows/ci.yml`).
 */
const prebuilt = process.env["TEST_PACKAGES"];

/** Where `servedExample` writes grading packages, served under `/test-packages/`. */
const packages =
  prebuilt === undefined
    ? mkdtemp(join(tmpdir(), "dp-wasm-test-packages-"))
    : Promise.resolve(resolve(prebuilt));

const bundled = new Map<string, Promise<string>>();

/**
 * Bundles an example's public graders with `dp-grade --bundle`, once, and
 * gives the path its manifest is served at.
 */
export function servedExample(name: string): Promise<string> {
  let path = bundled.get(name);
  if (path === undefined) {
    path = (async () => {
      const dir = join(await packages, name);
      if (prebuilt === undefined) {
        const run = promisify(execFile);
        const args = ["--conditions=source", dpGrade, example(name), "--bundle", dir];
        await run(process.execPath, args);
      }
      return `/test-packages/${name}/manifest.json`;
    })();
    bundled.set(name, path);
  }
  return path;
}

/** Serves the grading packages `servedExample` wrote. */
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
