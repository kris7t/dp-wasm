/**
 * Builds the in-browser runner's sandbox files, the same for all
 * assignments, with the runtimes `dp-grade --bundle` bundles for:
 *
 *   npm run build:sandbox [-- <dir>]    (default: dist/sandbox)
 *
 * Serve the directory from the page's origin (see `@dp-wasm/browser`).
 */
import { resolve } from "node:path";

import { writeSandbox } from "@dp-wasm/browser/build/vite";

import { BROWSER_RUNTIMES } from "../src/bundle.ts";

const dir = resolve(process.argv[2] ?? "dist/sandbox");
await writeSandbox(dir, BROWSER_RUNTIMES);
process.stderr.write(`wrote ${dir}\n`);
