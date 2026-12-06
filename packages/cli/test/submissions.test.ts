import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { JobResult } from "@dp-wasm/protocol";

import { gradeBatch } from "../src/batch.ts";
import { readSubmission, submissionFiles } from "../src/submissions.ts";

void describe("submissionFiles", () => {
  let dir: string;
  let cwd: string;
  before(async () => {
    cwd = process.cwd();
    dir = await mkdtemp(join(tmpdir(), "dp-wasm-submissions-"));
    // One directory per student, each with a file of the same name.
    for (const student of ["bob", "alice"]) {
      await mkdir(join(dir, "subs", student), { recursive: true });
      await writeFile(join(dir, "subs", student, "fib.ex"), "");
      await writeFile(join(dir, "subs", student, "notes.txt"), "");
    }
    await writeFile(join(dir, "subs", "carol.ex"), "");
    await symlink(join(dir, "subs", "alice", "fib.ex"), join(dir, "link.ex"));
    process.chdir(dir);
  });
  after(async () => {
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  });

  void it("identifies files by their paths as given, and finds them in directories", async () => {
    const files = await submissionFiles({
      inputs: ["subs/bob/fib.ex", "subs/alice", "subs"],
      extension: ".ex",
    });
    assert.deepEqual(files, ["subs/bob/fib.ex", "subs/alice/fib.ex", "subs/carol.ex"]);
  });

  void it("expands glob patterns itself, in order", async () => {
    const files = await submissionFiles({
      inputs: ["subs/*/fib.ex", "subs/*.ex"],
      extension: ".ex",
      glob: true,
    });
    assert.deepEqual(files, ["subs/alice/fib.ex", "subs/bob/fib.ex", "subs/carol.ex"]);
    await assert.rejects(
      submissionFiles({ inputs: ["subs/*/missing.ex"], extension: ".ex", glob: true }),
      /nothing matches subs\/\*\/missing\.ex/,
    );
  });

  void it("refuses an input that is neither a directory nor a regular file", async (t) => {
    try {
      execFileSync("mkfifo", ["subs/fifo.ex"]);
    } catch {
      t.skip("mkfifo is unavailable");
      return;
    }
    try {
      await assert.rejects(
        submissionFiles({ inputs: ["subs/carol.ex", "subs/fifo.ex"], extension: ".ex" }),
        /subs\/fifo\.ex is not a regular file/,
      );
      await assert.rejects(
        submissionFiles({ inputs: ["subs/*.ex"], extension: ".ex", glob: true }),
        /subs\/fifo\.ex is not a regular file/,
      );
      // Only files are looked for in a directory.
      assert.deepEqual(await submissionFiles({ inputs: ["subs"], extension: ".ex" }), [
        "subs/carol.ex",
      ]);
    } finally {
      await rm("subs/fifo.ex");
    }
  });

  void it("refuses a file reached twice, whose results couldn't be told apart", async () => {
    await assert.rejects(
      submissionFiles({ inputs: ["subs/carol.ex", "subs"], extension: ".ex" }),
      /subs\/carol\.ex is given twice/,
    );
    await assert.rejects(
      submissionFiles({ inputs: ["subs/alice", "link.ex"], extension: ".ex" }),
      /subs\/alice\/fib\.ex and link\.ex are the same submission/,
    );
  });
});

void describe("readSubmission", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "dp-wasm-read-"));
    await writeFile(join(dir, "good.ex"), "0123456789");
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  void it("reads one byte more than the limit at most", async () => {
    assert.equal(await readSubmission(join(dir, "good.ex"), 100), "0123456789");
    assert.equal(await readSubmission(join(dir, "good.ex"), 4), "01234");
  });

  void it("refuses anything but a regular file", async () => {
    await assert.rejects(readSubmission(dir, 100), /not a regular file/);
  });

  // A path that was a regular file when the batch was put together, but no longer is.
  void it("doesn't let a FIFO without a writer stall the batch", async (t) => {
    const fifo = join(dir, "fifo.ex");
    try {
      execFileSync("mkfifo", [fifo]);
    } catch {
      t.skip("mkfifo is unavailable");
      return;
    }
    const results = await gradeBatch({
      files: [fifo, join(dir, "good.ex")],
      concurrency: 1,
      graders: [],
      read: (file) => readSubmission(file, 100),
      grade: (file, source): Promise<JobResult> =>
        Promise.resolve({
          submission: file,
          status: "graded",
          compile: { ok: true, diagnostics: [] },
          tests: [],
          score: source.length,
          maxScore: 1,
          graders: [],
          verdict: { kind: "none" },
          durationMs: 0,
        }),
    });
    assert.deepEqual(
      results.map((r) => [r.status, r.error]),
      [
        ["input_error", "The submission couldn't be read: not a regular file"],
        ["graded", undefined],
      ],
    );
  });
});
