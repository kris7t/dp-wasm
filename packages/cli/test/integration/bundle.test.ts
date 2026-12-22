/**
 * End-to-end: `dp-grade --bundle` compiles an example assignment's public
 * grader into a grading package, which grades like the grader it came
 * from. Popcorn's needs the cooked bundle (`npm run build:bundle`).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { GradingPackageManifest } from "@dp-wasm/browser";
import { integrity, runtimeFingerprint } from "@dp-wasm/browser/build";
import { popcornBrowserRuntime } from "@dp-wasm/browser-popcorn/build";
import { swiplBrowserRuntime } from "@dp-wasm/browser-swipl/build";
import { compiledGrader, maxMessageBytes, runJob } from "@dp-wasm/core";
import type { JobResult } from "@dp-wasm/model";
import { ProcessPool } from "@dp-wasm/node";

const root = join(import.meta.dirname, "../../../..");
const example = join(root, "examples/elixir/fib");
const bundle = join(root, "packages/runtime-popcorn/bundle/index.mjs");
const main = join(root, "packages/cli/src/main.ts");

const run = promisify(execFile);

/** Bundles `assignment` into `dir/package`, and reads its manifest. */
async function bundled(assignment: string, dir: string): Promise<GradingPackageManifest> {
  await run(process.execPath, [
    "--conditions=source",
    main,
    assignment,
    "--bundle",
    join(dir, "package"),
  ]);
  return GradingPackageManifest.parse(
    JSON.parse(await readFile(join(dir, "package/manifest.json"), "utf8")),
  );
}

/** Grades one of `assignment`'s submissions with the graders of its package in `dir`. */
async function gradeBundled(
  manifest: GradingPackageManifest,
  dir: string,
  assignment: string,
  submission: string,
): Promise<JobResult> {
  const file = async (url: string) => new Uint8Array(await readFile(join(dir, "package", url)));
  const graders = await Promise.all(
    manifest.graders.map(async ({ name, artifact, modules, tests, minScore }) =>
      compiledGrader(
        {
          kind: "compiled",
          name,
          artifact: await file(artifact.url),
          ...(modules && { modules: await Promise.all(modules.map((ref) => file(ref.url))) }),
          tests,
          ...(minScore && { minScore }),
        },
        manifest.limits.graderArtifactBytes,
      ),
    ),
  );
  const pool = new ProcessPool({ jobs: 1, maxMessageBytes: maxMessageBytes(manifest.limits) });
  try {
    return await runJob(pool, {
      submission,
      source: await readFile(join(assignment, "submissions", submission), "utf8"),
      fileName: manifest.submission.fileName,
      maxBytes: manifest.submission.maxBytes,
      runtime: manifest.runtime.id,
      limits: manifest.limits,
      isolation: manifest.isolation,
      graders,
    });
  } finally {
    await pool.close();
  }
}

void describe(
  "dp-grade --bundle",
  { skip: !existsSync(bundle) && "run npm run build:bundle first" },
  () => {
    let dir: string;
    let manifest: GradingPackageManifest;
    const file = (url: string) => readFile(join(dir, "package", url));

    before(async () => {
      dir = await mkdtemp(join(tmpdir(), "dp-wasm-bundle-"));
      manifest = await bundled(example, dir);
    });

    after(() => rm(dir, { recursive: true, force: true }));

    void it("bundles the public grader only, pinned to the runtime's files", async () => {
      assert.deepEqual(
        manifest.graders.map((grader) => grader.name),
        ["public"],
      );
      assert.deepEqual(manifest.runtime, {
        id: "popcorn",
        fingerprint: await runtimeFingerprint(popcornBrowserRuntime()),
      });
      assert.equal(manifest.submission.fileName, "solution.exs");
    });

    void it("warns of process isolation, which browsers don't have", async () => {
      const out = join(dir, "process-package");
      const args = ["--conditions=source", main, example, "--bundle", out];
      const { stderr } = await run(process.execPath, [...args, "--student-isolation", "process"]);
      assert.match(stderr, /warning: browsers can't .* they run student VMs, .* with vm isolation/);
      const quiet = await run(process.execPath, args);
      assert.doesNotMatch(quiet.stderr, /warning: browsers/);
    });

    void it("stores its files by content, with compressed copies of the same bytes", async () => {
      for (const ref of manifest.graders.flatMap((g) => [g.artifact, ...(g.modules ?? [])])) {
        const bytes = await file(ref.url);
        assert.equal(integrity(bytes), ref.integrity);
        assert.equal(bytes.byteLength, ref.size);
        assert.deepEqual(gunzipSync(await file(`${ref.url}.gz`)), bytes);
        assert.deepEqual(brotliDecompressSync(await file(`${ref.url}.br`)), bytes);
      }
    });

    void it("stores each module as a BEAM file, but not the reference solution", async () => {
      const [grader] = manifest.graders;
      assert.ok(grader);
      const refs = [grader.artifact, ...(grader.modules ?? [])];
      assert.ok(refs.every((ref) => ref.url.endsWith(".beam")));
      const files = await Promise.all(refs.map((ref) => file(ref.url)));
      assert.ok(files.every((bytes) => bytes.subarray(0, 4).toString() === "FOR1"));
      // The script's module, then the included file's.
      assert.ok(files[0]?.includes("Elixir.DpGrader.Script"));
      assert.deepEqual(
        files.slice(1).map((bytes) => bytes.includes("Elixir.FibChecks")),
        [true],
      );
      assert.ok(files.every((bytes) => !bytes.includes("FibReference")));
    });

    void it("stores a module the graders share once", async () => {
      // The example, with its hidden grader made public: both include lib/fib_checks.ex.
      const shared = join(dir, "shared");
      await cp(example, shared, { recursive: true });
      const assignment = JSON.parse(await readFile(join(shared, "assignment.json"), "utf8")) as {
        graders: { visibility: string }[];
      };
      for (const grader of assignment.graders) grader.visibility = "public";
      await writeFile(join(shared, "assignment.json"), JSON.stringify(assignment));
      const out = join(dir, "shared-package");
      await run(process.execPath, ["--conditions=source", main, shared, "--bundle", out]);
      const both = GradingPackageManifest.parse(
        JSON.parse(await readFile(join(out, "manifest.json"), "utf8")),
      );
      const [a, b] = both.graders;
      assert.ok(a?.modules && b?.modules);
      assert.deepEqual(a.modules, b.modules);
      assert.notEqual(a.artifact.url, b.artifact.url);
      const stored = (await readdir(join(out, "files"))).filter((name) => name.endsWith(".beam"));
      assert.equal(stored.length, 2 + a.modules.length);
    });

    void it("grades with the bundled grader", async () => {
      const result = await gradeBundled(manifest, dir, example, "good.exs");
      assert.equal(result.status, "graded");
      assert.equal(result.score, 2);
    });

    void it("refuses to bundle a hidden grader", async () => {
      const out = join(dir, "hidden");
      await assert.rejects(
        run(process.execPath, [
          "--conditions=source",
          main,
          example,
          "--bundle",
          out,
          "-g",
          "hidden",
        ]),
        (error: { code: number; stderr: string }) => {
          assert.equal(error.code, 1);
          assert.match(error.stderr, /only public graders may be bundled, not hidden/);
          return true;
        },
      );
      assert.equal(existsSync(out), false);
    });
  },
);

void describe("dp-grade --bundle with SWI-Prolog", () => {
  const prolog = join(root, "examples/prolog/fib");
  let dir: string;
  let manifest: GradingPackageManifest;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "dp-wasm-bundle-"));
    manifest = await bundled(prolog, dir);
  });

  after(() => rm(dir, { recursive: true, force: true }));

  void it("stores the public grader as QLF files, but not the reference solution", async () => {
    assert.deepEqual(manifest.runtime, {
      id: "swipl",
      fingerprint: await runtimeFingerprint(swiplBrowserRuntime()),
    });
    const [grader] = manifest.graders;
    assert.ok(grader);
    // The script's QLF, then the included file's.
    const refs = [grader.artifact, ...(grader.modules ?? [])];
    assert.ok(refs.every((ref) => ref.url.endsWith(".qlf")));
    const files = await Promise.all(refs.map((ref) => readFile(join(dir, "package", ref.url))));
    assert.ok(files.every((bytes) => bytes.subarray(0, 20).toString() === "SWI-Prolog .qlf file"));
    assert.equal(files.length, 2);
    assert.ok(files[1]?.includes("fib_checks"));
    assert.ok(files.every((bytes) => !bytes.includes("fib_reference")));
  });

  void it("grades with the bundled grader", async () => {
    const result = await gradeBundled(manifest, dir, prolog, "good.pl");
    assert.equal(result.status, "graded");
    assert.equal(result.score, 5);
  });
});
