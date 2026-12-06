import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { ReportFile } from "../src/report-file.ts";

void describe("ReportFile", () => {
  let root: string;
  let dir: string;
  let umask: number;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "dp-wasm-report-"));
    umask = process.umask(0o022);
  });
  after(async () => {
    process.umask(umask);
    await rm(root, { recursive: true, force: true });
  });
  let n = 0;
  beforeEach(async () => {
    dir = join(root, String(n++));
    await mkdir(dir);
  });

  const mode = async (path: string) => (await lstat(path)).mode & 0o777;

  void it("is readable only by its owner despite the umask", async () => {
    const path = join(dir, "results.json");
    {
      await using report = await ReportFile.create(path);
      await report.commit("{}\n");
    }
    assert.equal(await readFile(path, "utf8"), "{}\n");
    assert.equal(await mode(path), 0o600);
    assert.deepEqual(await readdir(dir), ["results.json"]);
  });

  void it("replaces an existing file and its mode", async () => {
    const path = join(dir, "results.json");
    await writeFile(path, "old", { mode: 0o644 });
    await using report = await ReportFile.create(path);
    assert.equal(await readFile(path, "utf8"), "old", "untouched until committed");
    await report.commit("new");
    assert.equal(await readFile(path, "utf8"), "new");
    assert.equal(await mode(path), 0o600);
  });

  void it("replaces a symbolic link instead of writing where it points", async () => {
    const target = join(dir, "public.json");
    const path = join(dir, "results.json");
    await writeFile(target, "public", { mode: 0o644 });
    await symlink(target, path);
    {
      await using report = await ReportFile.create(path);
      await report.commit("secret");
    }
    assert.equal(await readFile(target, "utf8"), "public");
    assert.ok((await lstat(path)).isFile());
    assert.equal(await readFile(path, "utf8"), "secret");
    assert.equal(await mode(path), 0o600);
  });

  void it("refuses a destination that isn't a regular file", async () => {
    await assert.rejects(ReportFile.create(dir), /is not a regular file; omit -o/);
    await assert.rejects(ReportFile.create("/dev/null"), /is not a regular file/);
    assert.deepEqual(await readdir(dir), []);
  });

  void it("fails at once in a directory it can't create the file in", async () => {
    await assert.rejects(ReportFile.create(join(dir, "missing", "results.json")), {
      code: "ENOENT",
    });
  });

  void it("removes its temporary file if not committed", async () => {
    const path = join(dir, "results.json");
    await writeFile(path, "old");
    const report = await ReportFile.create(path);
    assert.equal((await readdir(dir)).length, 2);
    await report[Symbol.asyncDispose]();
    assert.deepEqual(await readdir(dir), ["results.json"]);
    assert.equal(await readFile(path, "utf8"), "old");
  });

  void it("removes its temporary file when the process exits at once", async () => {
    const path = join(dir, "results.json");
    // Leaves the file open, as a second stop signal's process.exit() would.
    const report = await ReportFile.create(path);
    assert.equal((await readdir(dir)).length, 1);
    process.emit("exit", 0);
    assert.deepEqual(await readdir(dir), []);
    await report[Symbol.asyncDispose]().catch(() => undefined);
  });
});
