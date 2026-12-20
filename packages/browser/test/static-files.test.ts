import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { DEFAULT_ISOLATION, DEFAULT_LIMITS } from "@dp-wasm/model";

import { GradingPackageManifest } from "../src/grading-package.ts";
import { SandboxManifest } from "../src/files.ts";
import { bootstrapDocument } from "../src/sandbox.ts";
import {
  gradingPackageDirectory,
  integrity,
  runtimeFingerprint,
  sandboxDirectory,
  type SandboxFile,
  writeStaticDirectory,
} from "../build/static-files.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const js = (text: string): SandboxFile => ({ type: "text/javascript", bytes: bytes(text) });
const types = { artifact: ".art", module: ".mod" };
const fingerprint = (files: [string, SandboxFile][]) =>
  runtimeFingerprint({
    id: "test",
    module: "test",
    files: () => Promise.resolve(files),
    graderFiles: types,
  });

void describe("static directories", () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "dp-wasm-static-"));
  });

  after(() => rm(dir, { recursive: true, force: true }));

  void it("store each grader file once, by content, and list it with its integrity", () => {
    const shared = bytes("shared module");
    const { manifest, files } = gradingPackageDirectory(
      {
        runtime: { id: "test", fingerprint: integrity(bytes("runtime")) },
        submission: { fileName: "solution.exs", maxBytes: 1000 },
        limits: DEFAULT_LIMITS,
        isolation: DEFAULT_ISOLATION,
        graders: ["a", "b"].map((name) => ({
          kind: "compiled",
          name,
          artifact: bytes(`artifact ${name}`),
          modules: [shared],
          tests: [{ name: "t", maxScore: 1 }],
        })),
      },
      types,
    );
    assert.deepEqual(GradingPackageManifest.parse(manifest), manifest);
    const [a, b] = manifest.graders;
    assert.equal(a?.modules?.[0]?.url, b?.modules?.[0]?.url);
    assert.notEqual(a?.artifact.url, b?.artifact.url);
    assert.equal([...files.entries()].length, 3);
    for (const [ref, extension] of [
      [a?.artifact, "art"],
      [a?.modules?.[0], "mod"],
    ] as const) {
      assert.ok(ref);
      assert.match(ref.url, new RegExp(`^files/[0-9a-f]{32}\\.${extension}$`));
      const stored = files.get(ref.url);
      assert.ok(stored);
      assert.equal(ref.integrity, integrity(stored));
    }
  });

  void it("list the sandbox files by path, with each runtime's fingerprint and the bootstrap document", async () => {
    const runtime: [string, SandboxFile][] = [
      ["rt/index.mjs", js("export {}")],
      ["rt/vm.wasm", { type: "application/wasm", bytes: bytes("\0asm") }],
    ];
    const files = new Map([["sandbox/coordinator.js", js("coordinator")], ...runtime]);
    const { manifest, files: stored } = sandboxDirectory(files, [
      { id: "rt", paths: runtime.map(([p]) => p) },
    ]);
    assert.deepEqual(SandboxManifest.parse(manifest), manifest);
    assert.equal(new TextDecoder().decode(stored.get("bootstrap.html")), bootstrapDocument());
    assert.deepEqual(manifest.runtimes, [{ id: "rt", fingerprint: await fingerprint(runtime) }]);
    assert.deepEqual(
      manifest.files.map((file) => [file.path, file.type, extname(file.url)]),
      [
        ["sandbox/coordinator.js", "text/javascript", ".js"],
        ["rt/index.mjs", "text/javascript", ".mjs"],
        ["rt/vm.wasm", "application/wasm", ".wasm"],
      ],
    );
  });

  void it("fingerprint a runtime by its files' paths and contents, in any order", async () => {
    const files: [string, SandboxFile][] = [
      ["a.mjs", js("a")],
      ["b.mjs", js("b")],
    ];
    const base = await fingerprint(files);
    assert.equal(await fingerprint([...files].reverse()), base);
    assert.notEqual(await fingerprint([["c.mjs", js("a")], files[1] ?? ["", js("")]]), base);
    assert.notEqual(await fingerprint([files[0] ?? ["", js("")], ["b.mjs", js("B")]]), base);
  });

  void it("are written with compressed copies, and replace the one there before", async () => {
    const target = join(dir, "package");
    const write = async (text: string) => {
      const { manifest, files } = gradingPackageDirectory(
        {
          runtime: { id: "test", fingerprint: integrity(bytes("runtime")) },
          submission: { fileName: "solution.exs", maxBytes: 1000 },
          limits: DEFAULT_LIMITS,
          isolation: DEFAULT_ISOLATION,
          graders: [{ kind: "compiled", name: "g", artifact: bytes(text.repeat(100)), tests: [] }],
        },
        types,
      );
      await writeStaticDirectory(target, { manifest, files });
      return manifest;
    };
    await write("first");
    const manifest = await write("second");
    const url = manifest.graders[0]?.artifact.url ?? "";
    const stored = await readFile(join(target, url));
    assert.equal(integrity(stored), manifest.graders[0]?.artifact.integrity);
    assert.deepEqual(gunzipSync(await readFile(join(target, `${url}.gz`))), stored);
    assert.deepEqual(brotliDecompressSync(await readFile(join(target, `${url}.br`))), stored);
    assert.deepEqual(
      JSON.parse(await readFile(join(target, "manifest.json"), "utf8")) as unknown,
      manifest,
    );
    // The first version's files are gone, and nothing was left beside it.
    assert.equal((await readdir(join(target, "files"))).length, 3);
    assert.deepEqual(await readdir(dir), ["package"]);
  });

  void it("refuse to replace a directory that isn't one, leaving nothing behind", async () => {
    const target = join(dir, "other");
    await mkdir(target);
    await writeFile(join(target, "notes.txt"), "keep me");
    const { manifest, files } = sandboxDirectory(new Map([["a.js", js("a")]]), []);
    await assert.rejects(writeStaticDirectory(target, { manifest, files }), /is in the way/);
    assert.deepEqual(await readdir(target), ["notes.txt"]);
    assert.deepEqual((await readdir(dir)).sort(), ["other", "package"]);
  });
});
