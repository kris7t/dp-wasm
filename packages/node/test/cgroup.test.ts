import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { parseConfineMode, parseSandboxUser, type SandboxUser } from "@dp-wasm/node";

import { CgroupDelegation, type CgroupPaths, JobCgroup, SandboxCgroup } from "../src/cgroup.ts";
import { type JobConfiner, JobSandbox } from "../src/confinement.ts";
import { resolveUsers } from "../src/sandbox-users.ts";
import { runningUids, UidAllocator } from "../src/uid-allocator.ts";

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

    const job = await result.delegation.createJob({ cpus: 1.5 });
    assert.equal(await readFile(join(job.path, "cpu.max"), "utf8"), "15000 10000");
    assert.equal(await readFile(join(job.path, "cgroup.subtree_control"), "utf8"), "+memory +pids");
    const sandbox = await job.create("student", { memoryBytes: 1 << 30, pids: 100 });
    assert.equal(sandbox.path, join(job.path, "student-1"));
    assert.equal(await readFile(join(sandbox.path, "memory.max"), "utf8"), String(1 << 30));
    assert.equal(await readFile(join(sandbox.path, "memory.oom.group"), "utf8"), "1");
    assert.equal(await readFile(join(sandbox.path, "pids.max"), "utf8"), "100");
    await sandbox.add(1234);
    assert.equal(await readFile(join(sandbox.path, "cgroup.procs"), "utf8"), "1234");
  });

  void it("kills and removes job cgroups an earlier coordinator left behind", async () => {
    const { paths, scope } = await fakeSystem(dir, {});
    // A coordinator that is gone, this one (whose pid an earlier run had),
    // and one that is running: its parent. Earlier versions had no job
    // cgroups, only host processes' (`sandbox-*`).
    const gone = join(scope, "job-999999999-1");
    const reused = join(scope, `sandbox-${String(process.pid)}-3`);
    const running = join(scope, `job-${String(process.ppid)}-1`);
    for (const path of [gone, reused, running]) await mkdir(path);
    // An empty child cgroup, which is removed first.
    await mkdir(join(gone, "student-1"));
    const result = await CgroupDelegation.acquire(paths);
    assert.ok(result.ok);
    // The fake cgroup files keep the directories, but the killing shows.
    assert.equal(await readFile(join(gone, "cgroup.kill"), "utf8"), "1");
    assert.equal(await readFile(join(reused, "cgroup.kill"), "utf8"), "1");
    await assert.rejects(readFile(join(running, "cgroup.kill"), "utf8"), { code: "ENOENT" });
    assert.deepEqual(await readdir(gone), ["cgroup.kill"]);
    // Directories that keep a file can't be removed, like populated cgroups.
    assert.deepEqual([...result.delegation.leftovers].sort(), [gone, reused].sort());
  });

  void it("is acquired once per process, so that later pools don't sweep earlier ones", async () => {
    const { paths, scope } = await fakeSystem(dir, {});
    const first = await CgroupDelegation.acquire(paths);
    assert.ok(first.ok);
    const job = await first.delegation.createJob({ cpus: 1 });
    const second = await CgroupDelegation.acquire(paths);
    assert.ok(second.ok);
    assert.equal(second.delegation, first.delegation);
    await assert.rejects(readFile(join(job.path, "cgroup.kill"), "utf8"), { code: "ENOENT" });
    const next = await second.delegation.createJob({ cpus: 1 });
    assert.notEqual(next.path, job.path);
    assert.ok(next.path.startsWith(scope));
  });

  void it("removes a cgroup whose limits can't be set", async () => {
    const { paths } = await fakeSystem(dir, {});
    const result = await CgroupDelegation.acquire(paths);
    assert.ok(result.ok);
    const job = await result.delegation.createJob({ cpus: 1 });
    const limits = {
      memoryBytes: 1 << 30,
      get pids(): number {
        throw new Error("no pids limit");
      },
    };
    await assert.rejects(job.create("student", limits), { message: "no pids limit" });
    const entries = await readdir(job.path, { withFileTypes: true });
    assert.deepEqual(
      entries.filter((entry) => entry.isDirectory()),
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

/** A job cgroup that records what happens to it. */
class FakeJobCgroup extends JobCgroup {
  readonly events: string[];

  constructor(events: string[]) {
    super("/nonexistent/job");
    this.events = events;
  }

  override create(name: string): Promise<SandboxCgroup> {
    this.events.push(`create ${name}`);
    return Promise.resolve(new SandboxCgroup(`${this.path}/${name}`));
  }

  override kill(): Promise<void> {
    this.events.push("kill job");
    return Promise.resolve();
  }

  override remove(): Promise<boolean> {
    this.events.push("remove job");
    return Promise.resolve(true);
  }
}

/** A confiner with fake cgroups, or none (`confined: false`). */
function fakeConfiner(confined = true) {
  const events: string[] = [];
  const confiner: JobConfiner = {
    user: () => Promise.resolve(undefined),
    releaseUser: () => undefined,
    jobCgroup: () => {
      events.push("job");
      return Promise.resolve(confined ? new FakeJobCgroup(events) : null);
    },
    hostCgroup: (job, role) => job.create(role, { memoryBytes: 1, pids: 1 }),
    removeHostCgroup: (cgroup) => {
      events.push(`remove ${cgroup.path.split("/").pop() ?? ""}`);
      return Promise.resolve(true);
    },
    log: (message) => events.push(message),
  };
  return { confiner, events };
}

void describe("JobSandbox", () => {
  void it("puts the job's host processes in one cgroup, removed after theirs", async () => {
    const { confiner, events } = fakeConfiner();
    const sandbox = new JobSandbox(confiner);
    const [student, grader] = await Promise.all([
      sandbox.cgroup("student", "job"),
      sandbox.cgroup("grader", "job"),
    ]);
    assert.ok(student !== null && grader !== null);
    let closed = false;
    const closing = sandbox.close().then(() => {
      closed = true;
    });
    await sandbox.removeCgroup(student);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    await sandbox.removeCgroup(grader);
    await closing;
    assert.deepEqual(events, [
      "job",
      "create student",
      "create grader",
      "remove student",
      "remove grader",
      "kill job",
      "remove job",
    ]);
    await assert.rejects(sandbox.cgroup("student", "job"), /the job is over/);
  });

  void it("has nothing to remove without cgroups", async () => {
    const { confiner, events } = fakeConfiner(false);
    const sandbox = new JobSandbox(confiner);
    assert.equal(await sandbox.cgroup("student", "job"), null);
    await sandbox.close();
    assert.deepEqual(events, ["job"]);
    await new JobSandbox(confiner).close();
    assert.deepEqual(events, ["job"]);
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

  void it("never lets host processes run as root", () => {
    // Told it runs as root, a process that isn't can't switch users either.
    const users: SandboxUser[] = process.getuid?.() === 0 ? ["none"] : ["none", "auto"];
    for (const user of users) {
      assert.throws(() => resolveUsers(user, true), /host processes don't run as root/);
      assert.equal(resolveUsers(user, false), null);
    }
    // An embedding service's options are checked like a flag.
    for (const setting of [
      { student: { uid: 0, gid: 0 }, grader: { uid: 1002, gid: 1002 } },
      { student: { uid: 1001, gid: 1001 }, grader: { uid: 1001, gid: 5 } },
      { first: 0, last: 5 },
      { first: 6, last: 5 },
      { first: 1.5, last: 5 },
      "root",
    ]) {
      assert.throws(() => resolveUsers(setting as SandboxUser, true), /invalid sandbox user/);
    }
    assert.deepEqual(resolveUsers({ first: 5, last: 6 }, true), {
      kind: "range",
      range: { first: 5, last: 6 },
    });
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
  const none = () => Promise.resolve(new Set<number>());

  void it("hands out uids in order, never one in use, wrapping around", async () => {
    const uids = new UidAllocator({ first: 10, last: 12 }, { handedOut: new Set(), running: none });
    assert.deepEqual(
      [await uids.acquire(), await uids.acquire(), await uids.acquire()],
      [10, 11, 12],
    );
    await assert.rejects(uids.acquire(), /every sandbox uid from 10 to 12 is in use/);
    uids.release(11);
    assert.equal(await uids.acquire(), 11);
    uids.release(10);
    uids.release(12);
    // Wrapping around continues after the last one handed out.
    assert.equal(await uids.acquire(), 12);
    assert.equal(await uids.acquire(), 10);
  });

  void it("never hands out a uid another allocator of the process handed out", async () => {
    const handedOut = new Set<number>();
    const first = new UidAllocator({ first: 10, last: 11 }, { handedOut, running: none });
    const second = new UidAllocator({ first: 11, last: 12 }, { handedOut, running: none });
    assert.equal(await second.acquire(), 11);
    assert.equal(await first.acquire(), 10);
    await assert.rejects(first.acquire(), /in use/);
    assert.equal(await second.acquire(), 12);
  });

  void it("never hands out the uid of a running process", async () => {
    const running = new Set([10]);
    const uids = new UidAllocator(
      { first: 10, last: 11 },
      { handedOut: new Set(), running: () => Promise.resolve(running) },
    );
    assert.equal(await uids.acquire(), 11);
    // Given back, but its process lives on, e.g. left behind by a crash.
    uids.release(11);
    running.add(11);
    await assert.rejects(uids.acquire(), /in use/);
    running.delete(10);
    assert.equal(await uids.acquire(), 10);
  });
});

void describe("runningUids", { skip: process.platform !== "linux" && "Linux only" }, () => {
  void it("reads the uids of running processes", async () => {
    assert.ok((await runningUids()).has(process.getuid?.() ?? -1));

    const proc = await fakeProc();
    try {
      await mkdir(join(proc, "7"));
      await writeFile(join(proc, "7/status"), "Name:\tx\nUid:\t5\t6\t7\t8\nGid:\t1\t1\t1\t1\n");
      // Gone meanwhile.
      await mkdir(join(proc, "9"));
      assert.deepEqual([...(await runningUids(proc))].sort(), [5, 6, 7, 8]);
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  });

  void it(
    "fails if it can't read a process's status",
    { skip: process.getuid?.() === 0 && "root can read anyway" },
    async () => {
      const proc = await fakeProc();
      try {
        await mkdir(join(proc, "7"));
        await writeFile(join(proc, "7/status"), "Uid:\t5\t5\t5\t5\n");
        await chmod(join(proc, "7/status"), 0o000);
        await assert.rejects(runningUids(proc), /can't tell which sandbox uids are free: EACCES/);
      } finally {
        await rm(proc, { recursive: true, force: true });
      }
    },
  );

  void it("fails unless a proc filesystem is mounted there", async () => {
    const proc = await fakeProc();
    try {
      const mountinfo = (...lines: string[]) =>
        writeFile(join(proc, "self/mountinfo"), lines.map((line) => `${line}\n`).join(""));
      const procfs = (id: number, parent: number) =>
        `${String(id)} ${String(parent)} 0:27 / ${proc} rw - proc proc rw`;
      const tmpfs = (id: number, parent: number) =>
        `${String(id)} ${String(parent)} 0:28 / ${proc} rw - tmpfs tmpfs rw`;
      // Something else mounted on top of it, by mount ids, whatever the order of the lines.
      await mountinfo(tmpfs(57, 56), procfs(56, 48));
      await assert.rejects(runningUids(proc), /is not a proc filesystem/);
      await mountinfo(procfs(57, 56), tmpfs(56, 48));
      assert.deepEqual([...(await runningUids(proc))], []);
      // Two mounts, neither on top of the other.
      await mountinfo(procfs(56, 48), procfs(57, 49));
      await assert.rejects(runningUids(proc), /mounts at .* are ambiguous/);
      // A stack beside a further mount.
      await mountinfo(procfs(56, 48), procfs(57, 56), tmpfs(58, 49));
      await assert.rejects(runningUids(proc), /mounts at .* are ambiguous/);
      await mountinfo("1 0 0:1 / / rw - ext4 /dev/sda1 rw");
      await assert.rejects(runningUids(proc), /nothing is mounted at/);
      await rm(join(proc, "self/mountinfo"));
      await assert.rejects(runningUids(proc), /can't tell which sandbox uids are free: ENOENT/);
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  });

  void it("fails if /proc hides processes of other users", async () => {
    const proc = await fakeProc("rw,hidepid=invisible");
    try {
      await assert.rejects(runningUids(proc), /mounted with hidepid=invisible/);
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
    const visible = await fakeProc("rw,hidepid=0");
    try {
      assert.deepEqual([...(await runningUids(visible))], []);
    } finally {
      await rm(visible, { recursive: true, force: true });
    }
  });
});

/** A fake /proc, mounted with `options`, without processes. */
async function fakeProc(options = "rw"): Promise<string> {
  const proc = await mkdtemp(join(tmpdir(), "dp-wasm-proc-"));
  await mkdir(join(proc, "self"));
  await writeFile(
    join(proc, "self/mountinfo"),
    `1 0 0:1 / / rw - ext4 /dev/sda1 rw\n56 48 0:27 / ${proc} rw,nosuid - proc proc ${options}\n`,
  );
  return proc;
}
