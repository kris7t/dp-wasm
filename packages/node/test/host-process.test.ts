import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { compilesStrings, type Permission, sandboxRuntimeProblem } from "../src/sandbox-runtime.ts";

const user = { uid: 1000, euid: 1000 };
const entry = join(import.meta.dirname, "../src/host-process.ts");

/** Starts a host process with `flags` and returns how it exited. */
async function start(flags: string[]): Promise<{ code: number; stderr: string }> {
  const args = ["--conditions=source", ...flags, entry];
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
    assert.match(run.stderr, /refusing to run: Node's permission model is not enabled/);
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
    assert.match(run.stderr, /refusing to run: network access is allowed/);
  });

  void it("refuses to run when it can compile code from strings", async () => {
    const root = join(import.meta.dirname, "../../..");
    const run = await start([
      "--permission",
      `--allow-fs-read=${join(root, "*")}`,
      "--no-warnings",
    ]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /refusing to run: it can compile code from strings/);
    assert.match(
      sandboxRuntimeProblem("26.13.1", { has: () => false }, user, true) ?? "",
      /compile code from strings/,
    );
    assert.equal(compilesStrings(), true, "the tests run without the flag");
  });

  void it("requires a Node that denies network access, whatever the permission check says", () => {
    const check = (version: string, permission: Permission | undefined) =>
      sandboxRuntimeProblem(version, permission, user, false);
    const denies = { has: () => false };
    assert.match(check("24.12.0", denies) ?? "", /Node 24\.12\.0 can't deny/);
    assert.match(check("25.0.0", denies) ?? "", /need Node 26 or later/);
    assert.equal(check("26.13.1", denies), null);
    assert.match(check("26.13.1", undefined) ?? "", /not enabled/);
    const throws = {
      has: () => {
        throw new Error("unknown scope");
      },
    };
    assert.match(check("26.13.1", throws) ?? "", /unknown scope/);
  });

  void it("refuses to run as root, by its real or its effective user", () => {
    const denies = { has: () => false };
    assert.equal(sandboxRuntimeProblem("26.13.1", denies, user, false), null);
    for (const ids of [
      { uid: 0, euid: 0 },
      { uid: 1000, euid: 0 },
      { uid: 0, euid: 1000 },
    ]) {
      assert.equal(sandboxRuntimeProblem("26.13.1", denies, ids, false), "it runs as root");
    }
    assert.equal(
      sandboxRuntimeProblem("26.13.1", denies, { uid: undefined, euid: undefined }, false),
      null,
    );
  });
});
