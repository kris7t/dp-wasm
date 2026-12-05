import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { submissionFiles } from "../src/submissions.ts";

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
