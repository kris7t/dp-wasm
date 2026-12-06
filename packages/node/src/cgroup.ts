/**
 * Confinement of sandbox host processes in cgroup v2, using a delegated
 * subtree directly through the cgroup filesystem (no systemd or helper
 * binaries). Available when this process's cgroup is writable and contains
 * nothing but this process and its ancestors, e.g. inside a container with a
 * writable cgroup mount, or under `systemd-run --user --scope -p Delegate=yes`.
 */
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Limits of one sandbox host process. */
export interface CgroupLimits {
  memoryBytes: number;
  /** Processes and threads (about a dozen threads per VM). */
  pids: number;
}

/**
 * Limits of one job, shared by its host processes (see {@link JobCgroup}).
 */
export interface JobLimits {
  /** CPUs its processes may use together (`cpu.max`), if the cpu controller is available. */
  cpus: number;
}

/**
 * The `cpu.max` period, in microseconds. Within a period, a job may use its
 * quota on all CPUs at once, e.g. its VM's threads when it boots, and those
 * bursts take CPUs from other jobs' student code. The kernel's default of
 * 100 ms lets them last up to 25 ms on 4 CPUs; 10 ms keeps them short.
 */
const CPU_PERIOD_US = 10_000;

export interface CgroupPaths {
  proc: string;
  cgroup: string;
}

const SYSTEM_PATHS: CgroupPaths = { proc: "/proc", cgroup: "/sys/fs/cgroup" };

/**
 * Removes job cgroups that an earlier coordinator left behind (it was
 * killed, or crashed), killing whatever is still in them, e.g. something an
 * escaped submission started. A sandbox cgroup is named after its
 * coordinator's pid: it is left behind if that process is gone, or is this
 * one, which hasn't created any yet (the sweep runs once per process, before
 * any; e.g. a restarted container, whose coordinator has the same pid).
 * Resolves the cgroups that couldn't be removed: their processes may live on.
 */
async function sweep(dir: string): Promise<string[]> {
  const leftovers: string[] = [];
  const entries = await readdir(dir).catch(() => []);
  for (const entry of entries) {
    // Earlier versions put host processes' cgroups (`sandbox-*`) directly here.
    const pid = /^(?:job|sandbox)-(\d+)-\d+$/.exec(entry)?.[1];
    if (pid === undefined || !(Number(pid) === process.pid || !running(Number(pid)))) continue;
    const cgroup = new Cgroup(join(dir, entry));
    await cgroup.kill();
    if (!(await cgroup.remove())) leftovers.push(cgroup.path);
  }
  return leftovers;
}

/** Whether a process with this pid exists (as any user). */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Leaf that holds the coordinator (and its ancestors), so controllers can be enabled. */
const LEAF = "dp-wasm-coordinator";

export type Delegation = { ok: true; delegation: CgroupDelegation } | { ok: false; reason: string };

/** Weight of the coordinator's leaf (jobs have the default, 100), so that it stays responsive under load. */
const COORDINATOR_WEIGHT = 400;

/** Acquisitions in this process, by the paths they were made with. */
const acquisitions = new Map<string, Promise<Delegation>>();

/**
 * A writable cgroup subtree with the memory and pids (and possibly cpu)
 * controllers. There is one per process, shared by all its pools, which must
 * therefore all be on the main thread: worker threads have the same pid, but
 * none of its state (see `Confiner`).
 */
export class CgroupDelegation {
  readonly root: string;
  /** Whether the cpu controller is available, for jobs' CPU limits and the coordinator's weight. */
  readonly cpu: boolean;
  /** Sandbox cgroups an earlier coordinator left behind that couldn't be removed. */
  readonly leftovers: readonly string[];
  #counter = 0;

  private constructor(root: string, cpu: boolean, leftovers: readonly string[]) {
    this.root = root;
    this.cpu = cpu;
    this.leftovers = leftovers;
  }

  /**
   * Finds and prepares a delegated subtree: moves this process and its
   * ancestors into a leaf cgroup, enables the controllers for children, and
   * sweeps what an earlier coordinator left behind. Done once per process:
   * later calls share the result, so that the sweep can't take another
   * pool's cgroups for leftovers and cgroup names stay unique.
   */
  static acquire(paths: CgroupPaths = SYSTEM_PATHS): Promise<Delegation> {
    const key = `${paths.proc}\0${paths.cgroup}`;
    let acquisition = acquisitions.get(key);
    if (acquisition === undefined) {
      acquisition = CgroupDelegation.#acquire(paths);
      acquisitions.set(key, acquisition);
    }
    return acquisition;
  }

  static async #acquire(paths: CgroupPaths): Promise<Delegation> {
    if (process.platform !== "linux") return unavailable("not Linux");
    const own = await ownCgroup(paths);
    if (own === null) return unavailable("no cgroup v2 hierarchy");
    let dir = join(paths.cgroup, own);

    // An earlier run in the same process tree already moved us into the leaf.
    if (basename(dir) === LEAF) dir = dirname(dir);

    const controllers = await readWords(join(dir, "cgroup.controllers"));
    if (controllers === null) return unavailable(`cannot read ${dir}`);
    for (const required of ["memory", "pids"]) {
      if (!controllers.includes(required))
        return unavailable(`the ${required} controller is not delegated`);
    }

    for (const file of ["cgroup.subtree_control", "cgroup.procs"]) {
      if (!(await writable(join(dir, file)))) return unavailable(`${dir} is not writable`);
    }

    const leaf = join(dir, LEAF);
    const members = await readPids(join(dir, "cgroup.procs"));
    const ancestors = await ancestorPids(paths);
    const strangers = members.filter((pid) => !ancestors.has(pid));
    if (strangers.length > 0) {
      return unavailable(`${dir} is shared with other processes (e.g. ${String(strangers[0])})`);
    }

    try {
      await mkdir(leaf, { recursive: true });
      // cgroup v2 forbids processes in a cgroup that delegates controllers.
      for (const pid of members) await writeFile(join(leaf, "cgroup.procs"), String(pid));
      await writeFile(join(dir, "cgroup.subtree_control"), "+memory +pids");
    } catch (error) {
      return unavailable(`setting up ${dir} failed: ${String(error)}`);
    }
    const leftovers = await sweep(dir);
    // The cpu controller is a bonus: without it, jobs' CPU use isn't limited.
    const cpu =
      controllers.includes("cpu") &&
      (await writeFile(join(dir, "cgroup.subtree_control"), "+cpu")
        .then(() => writeFile(join(leaf, "cpu.weight"), String(COORDINATOR_WEIGHT)))
        .then(
          () => true,
          () => false,
        ));
    return { ok: true, delegation: new CgroupDelegation(dir, cpu, leftovers) };
  }

  /**
   * Creates a cgroup for one job, which holds its host processes' cgroups.
   * If its limits can't be set, it is removed again: nobody else knows of it
   * yet.
   */
  async createJob(limits: JobLimits): Promise<JobCgroup> {
    const path = join(this.root, `job-${String(process.pid)}-${String(++this.#counter)}`);
    await mkdir(path);
    try {
      if (this.cpu) {
        const quota = Math.max(1000, Math.round(limits.cpus * CPU_PERIOD_US));
        await writeFile(join(path, "cpu.max"), `${String(quota)} ${String(CPU_PERIOD_US)}`);
      }
      await writeFile(join(path, "cgroup.subtree_control"), "+memory +pids");
    } catch (error) {
      await rmdir(path).catch(() => undefined);
      throw error;
    }
    return new JobCgroup(path);
  }
}

/** A cgroup this coordinator created. */
export class Cgroup {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Kills every process left in this cgroup and below (`cgroup.kill`, Linux
   * 5.14+; without it, nothing happens).
   */
  async kill(): Promise<void> {
    await writeFile(join(this.path, "cgroup.kill"), "1").catch(() => undefined);
  }

  /**
   * Removes the (empty) cgroup, child cgroups first; retries briefly while
   * the kernel releases them. Resolves whether it is gone.
   */
  async remove(): Promise<boolean> {
    const entries = await readdir(this.path, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) await new Cgroup(join(this.path, entry.name)).remove();
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rmdir(this.path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return false;
  }
}

/**
 * The cgroup of one job. Its host processes' cgroups are its children, so
 * that they share its CPU limit: a job's processes mostly take turns (the
 * grader waits while the student VM runs, and the other way around), and a
 * limit per job lets as many jobs run as there are CPUs for them, without
 * one job's VM boots slowing down another's student code. A CPU quota
 * throttles every thread of the cgroup once it is spent, so this only works
 * because a host process runs one VM and boots nothing in the background.
 */
export class JobCgroup extends Cgroup {
  #counter = 0;

  /**
   * Creates the cgroup of one of the job's host processes, with limits. If
   * its limits can't be set, it is removed again.
   */
  async create(name: string, limits: CgroupLimits): Promise<SandboxCgroup> {
    const path = join(this.path, `${name}-${String(++this.#counter)}`);
    await mkdir(path);
    try {
      const settings: [string, string][] = [
        ["memory.max", String(limits.memoryBytes)],
        ["memory.swap.max", "0"],
        // On OOM, kill the whole host process rather than some thread of it.
        ["memory.oom.group", "1"],
        ["pids.max", String(limits.pids)],
      ];
      for (const [file, value] of settings) {
        try {
          await writeFile(join(path, file), value);
        } catch (error) {
          // Swap accounting may be disabled; everything else must work.
          if (file !== "memory.swap.max") throw error;
        }
      }
    } catch (error) {
      await rmdir(path).catch(() => undefined);
      throw error;
    }
    return new SandboxCgroup(path);
  }
}

/** The cgroup of one sandbox host process. */
export class SandboxCgroup extends Cgroup {
  /** Moves a process, with all its threads, into this cgroup. */
  async add(pid: number): Promise<void> {
    await writeFile(join(this.path, "cgroup.procs"), String(pid));
  }

  /** Whether the kernel OOM-killed processes in this cgroup. */
  async oomKilled(): Promise<boolean> {
    const events = await readFile(join(this.path, "memory.events"), "utf8").catch(() => "");
    const match = /^oom_kill (\d+)$/m.exec(events);
    return match !== null && Number(match[1]) > 0;
  }
}

function unavailable(reason: string): Delegation {
  return { ok: false, reason };
}

async function ownCgroup(paths: CgroupPaths): Promise<string | null> {
  const content = await readFile(join(paths.proc, "self/cgroup"), "utf8").catch(() => "");
  const line = content.split("\n").find((l) => l.startsWith("0::"));
  return line === undefined ? null : line.slice(3);
}

/** This process and its ancestors. */
async function ancestorPids(paths: CgroupPaths): Promise<Set<number>> {
  const pids = new Set<number>();
  let pid = process.pid;
  while (pid > 0 && !pids.has(pid)) {
    pids.add(pid);
    const stat = await readFile(join(paths.proc, String(pid), "stat"), "utf8").catch(() => null);
    if (stat === null) break;
    // Fields after the command name, which is parenthesized and may contain spaces.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    pid = Number(fields[1]);
  }
  return pids;
}

async function readWords(path: string): Promise<string[] | null> {
  const content = await readFile(path, "utf8").catch(() => null);
  return content === null ? null : content.split(/\s+/).filter((w) => w !== "");
}

async function readPids(path: string): Promise<number[]> {
  return ((await readWords(path)) ?? []).map(Number);
}

async function writable(path: string): Promise<boolean> {
  return access(path, constants.W_OK).then(
    () => true,
    () => false,
  );
}
