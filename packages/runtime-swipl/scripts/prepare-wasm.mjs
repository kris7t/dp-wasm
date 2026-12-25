import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";
import { cookRuntime } from "../src/qlf.ts";
import { SwiplWasm, verifySwiplEngine } from "../src/wasm.ts";
import { prepareManual } from "./prepare-manual.mjs";

import {
  MAX_PAGES,
  MEMORY_IMPORT_MODULE,
  MEMORY_IMPORT_NAME,
  MIN_PAGES,
  PATCHED_WASM_SHA256,
} from "../src/assets.ts";

const IMPORT_SECTION = 2;
const MEMORY_SECTION = 5;
const UPSTREAM_WASM_SHA256 = "ee1d7df2569f194d0655705d06907f1067260c4115fd3ea7b9f3a0ae57a7e5f3";

/**
 * Replace the audited module's single defined memory with an import. Its
 * memory index and exports stay the same, and the same compiled module can
 * link to a different host-capped memory in each instance.
 */
function importMemory(bytes) {
  const imports = findSection(bytes, IMPORT_SECTION);
  const memory = findSection(bytes, MEMORY_SECTION);
  const [importCount, importEntries] = readU32(bytes, imports.content);
  const [memoryCount, limits] = readU32(bytes, memory.content);
  if (memoryCount !== 1 || bytes[limits] !== 1 || imports.end > memory.start) {
    throw new Error("expected one non-shared 32-bit Wasm memory with a maximum");
  }
  const [minPages, maxOffset] = readU32(bytes, limits + 1);
  const [maxPages, end] = readU32(bytes, maxOffset);
  if (end !== memory.end || minPages !== MIN_PAGES || maxPages !== MAX_PAGES) {
    throw new Error("unexpected SWI-Prolog memory limits");
  }

  const newImports = concat([
    writeU32(importCount + 1),
    bytes.subarray(importEntries, imports.end),
    writeName(MEMORY_IMPORT_MODULE),
    writeName(MEMORY_IMPORT_NAME),
    Uint8Array.of(2), // External kind memory.
    bytes.subarray(limits, end),
  ]);
  return concat([
    bytes.subarray(0, imports.start),
    Uint8Array.of(IMPORT_SECTION),
    writeU32(newImports.length),
    newImports,
    bytes.subarray(imports.end, memory.start),
    bytes.subarray(memory.end),
  ]);
}

function findSection(bytes, section) {
  // Skip the Wasm magic and version. The input is already integrity checked.
  for (let start = 8; start < bytes.length;) {
    const [length, content] = readU32(bytes, start + 1);
    const end = content + length;
    if (end > bytes.length) throw new Error("truncated Wasm section");
    if (bytes[start] === section) return { start, content, end };
    start = end;
  }
  throw new Error(`missing Wasm section ${String(section)}`);
}

function readU32(bytes, offset) {
  let value = 0;
  for (let shift = 0; shift <= 28; shift += 7) {
    const byte = bytes[offset++];
    if (byte === undefined || (shift === 28 && byte > 15)) break;
    value += (byte & 127) * 2 ** shift;
    if (byte < 128) return [value, offset];
  }
  throw new Error("invalid Wasm unsigned LEB128");
}

function writeU32(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  bytes.push(value);
  return Uint8Array.from(bytes);
}

function writeName(name) {
  const bytes = new TextEncoder().encode(name);
  return concat([writeU32(bytes.length), bytes]);
}

function concat(parts) {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function verifyHash(bytes, expected, description) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== expected) throw new Error(`unrecognized ${description}: ${hash}`);
}

const source = import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.wasm");
const upstream = await readFile(new URL(source));
verifyHash(upstream, UPSTREAM_WASM_SHA256, "upstream SWI-Prolog Wasm");

const patched = importMemory(upstream);
verifyHash(patched, PATCHED_WASM_SHA256, "patched SWI-Prolog Wasm");
const outDir = new URL("../dist/", import.meta.url);
await mkdir(outDir, { recursive: true });
await writeFile(new URL("swipl-web.wasm", outDir), patched);

// Compile with the exact engine that will load the QLFs.
const loader = import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js");
const data = await readFile(new URL("swipl-web.data", loader));
await verifySwiplEngine(patched, data);
const runtime = await SwiplWasm.compile(patched, data);
const read = async (fileName, dir) => ({
  fileName,
  source: await readFile(new URL(fileName, dir), "utf8"),
});
// The second is the formatter's, from lsp_server.
const libraries = ["../prolog/lib/", "../prolog/vendor/lsp_server/"].map(
  (dir) => new URL(dir, import.meta.url),
);
const sources = (
  await Promise.all(
    libraries.map(async (dir) => {
      const files = (await readdir(dir)).filter((name) => name.endsWith(".pl")).sort();
      return Promise.all(files.map((fileName) => read(fileName, dir)));
    }),
  )
).flat();
for (const entry of ["student_bridge", "grader", "language"]) {
  const qlf = await cookRuntime(runtime, initialize, entry, sources);
  await writeFile(new URL(entry + ".qlf", outDir), qlf);
}

// If it was extracted (`npm run build:manual`).
await prepareManual(runtime);
