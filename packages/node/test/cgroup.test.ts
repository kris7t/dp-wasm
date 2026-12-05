import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  CgroupDelegation,
  type CgroupPaths,
  parseConfineMode,
  parseSandboxUser,
  UidAllocator,
} from "@dp-wasm/node";

/** A fake /proc and cgroup filesystem: this process, its parent, and its cgroup. */
async function fakeSystem(dir: string, options: { members?: number[]; controllers?: string }) {
  const parent = 4242;
  const paths: CgroupPaths = { proc: join(dir, "proc"), cgroup: join(dir, "cgroup") };
  await mkdir(join(paths.proc, "self"), { recursive: true });
  await writeFile(join(paths.proc, "self/cgroup"), "1:net_cls:/\n0::/run-1.scope\n");
  for (const [pid, ppid, comm] of [
    [process.pid, parent, "node (main)"],
    [parent, 1, "sh"],
  ] as const) {
    await mkdir(join(paths.proc, String(pid)), { recursive: true });
    await writeFile(
      join(paths.proc, String(pid), "stat"),
      `${String(pid)} (${comm}) S ${String(ppid)} 0 0\n`,
    );
  }
  const scope = join(paths.cgroup, "run-1.scope");
  await mkdir(scope, { recursive: true });
  await writeFile(join(scope, "cgroup.controllers"), options.controllers ?? "cpu memory pids\n");
  await writeFile(join(scope, "cgroup.subtree_control"), "");
  await writeFile(
    join(scope, "cgroup.procs"),
    (options.members ?? [process.pid, parent]).join("\n"),
  );
  return { paths, scope };
}

void describe("CgroupDelegation", { skip: process.platform !== "linux" && "Linux only" }, () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dp-wasm-cgroup-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  void it("moves this process and its ancestors into a leaf and delegates controllers", async () => {
    const { paths, scope } = await fakeSystem(dir, {});
    const result = await CgroupDelegation.acquire(paths);
    assert.ok(result.ok, result.ok ? "" : result.reason);
    assert.equal(result.delegation.root, scope);
    // The fake files keep only the last write: "+memory +pids", then "+cpu".
    assert.equal(await readFile(join(scope, "cgroup.subtree_control"), "utf8"), "+cpu");
    // The fake file keeps only the last pid written; both were moved.
    assert.equal(await readFile(join(scope, "dp-wasm-coordinator/cgroup.procs"), "utf8"), "4242");

    assert.equal(result.delegation.cpu, true);
    assert.equal(await readFile(join(scope, "dp-wasm-coordinator/cpu.weight"), "utf8"), "400");

    const sandbox = await result.delegation.create({
      memoryBytes: 1 << 30,
      pids: 100,
      cpuWeight: 200,
    });
    assert.equal(await readFile(join(sandbox.path, "cpu.weight"), "utf8"), "200");
    assert.equal(await readFile(join(sandbox.path, "memory.max"), "utf8"), String(1 << 30));
    assert.equal(await readFile(join(sandbox.path, "memory.oom.group"), "utf8"), "1");
    assert.equal(await readFile(join(sandbox.path, "pids.max"), "utf8"), "100");
    await sandbox.add(1234);
    assert.equal(await readFile(join(sandbox.path, "cgroup.procs"), "utf8"), "1234");
  });

  void it("kills and removes sandbox cgroups an earlier coordinator left behind", async () => {
    const { paths, scope } = await fakeSystem(dir, {});
    // A coordinator that is gone, this one (whose pid an earlier run had),
    // and one that is running: its parent.
    const gone = join(scope, "sandbox-999999999-1");
    const reused = join(scope, `sandbox-${String(process.pid)}-3`);
    const running = join(scope, `sandbox-${String(process.ppid)}-1`);
    for (const path of [gone, reused, running]) await mkdir(path);
    const result = await CgroupDelegation.acquire(paths);
    assert.ok(result.ok);
    // The fake cgroup files keep the directories, but the killing shows.
    assert.equal(await readFile(join(gone, "cgroup.kill"), "utf8"), "1");
    assert.equal(await readFile(join(reused, "cgroup.kill"), "utf8"), "1");
    await assert.rejects(readFile(join(running, "cgroup.kill"), "utf8"), { code: "ENOENT" });
  });

  void it("removes a cgroup whose limits can't be set", async () => {
    const { paths } = await fakeSystem(dir, {});
    const result = await CgroupDelegation.acquire(paths);
    assert.ok(result.ok);
    const limits = {
      memoryBytes: 1 << 30,
      cpuWeight: 200,
      get pids(): number {
        throw new Error("no pids limit");
      },
    };
    await assert.rejects(result.delegation.create(limits), { message: "no pids limit" });
    const entries = await readdir(result.delegation.root);
    assert.deepEqual(
      entries.filter((entry) => entry.startsWith("sandbox-")),
      [],
    );
  });

  void it("refuses a cgroup shared with unrelated processes", async () => {
    const { paths } = await fakeSystem(dir, { members: [process.pid, 4242, 777] });
    const result = await CgroupDelegation.acquire(paths);
    assert.ok(!result.ok);
    assert.match(result.reason, /shared with other processes \(e\.g\. 777\)/);
  });

  void it("requires the memory and pids controllers", async () => {
    const { paths } = await fakeSystem(dir, { controllers: "cpu memory\n" });
    const result = await CgroupDelegation.acquire(paths);
    assert.match(result.ok ? "" : result.reason, /pids controller/);
  });

  void it(
    "requires write access",
    { skip: process.getuid?.() === 0 && "root can write anyway" },
    async () => {
      const { paths, scope } = await fakeSystem(dir, {});
      await chmod(join(scope, "cgroup.subtree_control"), 0o444);
      const result = await CgroupDelegation.acquire(paths);
      assert.match(result.ok ? "" : result.reason, /not writable/);
    },
  );

  void it("reports a missing cgroup v2 hierarchy", async () => {
    const paths: CgroupPaths = { proc: join(dir, "proc"), cgroup: join(dir, "cgroup") };
    const result = await CgroupDelegation.acquire(paths);
    assert.match(result.ok ? "" : result.reason, /no cgroup v2/);
  });
});

void describe("confinement settings", () => {
  void it("parses modes and users", () => {
    assert.equal(parseConfineMode("cgroup"), "cgroup");
    assert.equal(parseConfineMode("yes"), undefined);
    assert.equal(parseSandboxUser("required"), "required");
    assert.deepEqual(parseSandboxUser("1001:100,1002"), {
      student: { uid: 1001, gid: 100 },
      grader: { uid: 1002, gid: 1002 },
    });
    assert.equal(parseSandboxUser("1001"), undefined);
    assert.equal(parseSandboxUser("1001,1001:5"), undefined);
    assert.equal(parseSandboxUser("bob,alice"), undefined);
    assert.equal(parseSandboxUser("0,1002"), undefined);
  });

  void it("parses a range of uids", () => {
    assert.deepEqual(parseSandboxUser("2000000000-2000000009"), {
      first: 2_000_000_000,
      last: 2_000_000_009,
    });
    assert.deepEqual(parseSandboxUser("5-5"), { first: 5, last: 5 });
    assert.equal(parseSandboxUser("10-5"), undefined);
    assert.equal(parseSandboxUser("0-5"), undefined);
    assert.equal(parseSandboxUser("1-2147483648"), undefined);
  });
});

void describe("UidAllocator", () => {
  void it("hands out uids in order, never one in use, wrapping around", () => {
    const uids = new UidAllocator({ first: 10, last: 12 });
    assert.deepEqual([uids.acquire(), uids.acquire(), uids.acquire()], [10, 11, 12]);
    assert.throws(() => uids.acquire(), /every sandbox uid from 10 to 12 is in use/);
    uids.release(11);
    assert.equal(uids.acquire(), 11);
    uids.release(10);
    uids.release(12);
    // Wrapping around continues after the last one handed out.
    assert.equal(uids.acquire(), 12);
    assert.equal(uids.acquire(), 10);
  });
});
