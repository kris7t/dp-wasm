import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

const entry = join(import.meta.dirname, "../src/host-process.ts");

/** Starts a host process with `flags` and returns how it exited. */
async function start(flags: string[]): Promise<{ code: number; stderr: string }> {
  const args = ["--conditions=source", ...flags, entry, '{"warm":0}'];
  try {
    await promisify(execFile)(process.execPath, args, { timeout: 10_000 });
    return { code: 0, stderr: "" };
  } catch (error) {
    const { code, stderr } = error as { code?: number; stderr: string };
    return { code: code ?? -1, stderr };
  }
}

void describe("host process", () => {
  void it("refuses to run without the permission model", async () => {
    const run = await start([]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /must deny network access/);
  });

  void it("refuses to run with network access", async () => {
    const root = join(import.meta.dirname, "../../..");
    const run = await start([
      "--permission",
      `--allow-fs-read=${join(root, "*")}`,
      "--allow-net",
      "--no-warnings",
    ]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /must deny network access/);
  });
});
