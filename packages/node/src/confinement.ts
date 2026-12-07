/**
 * How host processes are confined: cgroups (delegation, per-job and per-host
 * limits, and cleanup) and the unprivileged users they run as (see `sandbox-users.ts`
 * and `uid-allocator.ts`).
 */
import { isMainThread } from "node:worker_threads";

import type { ProcessScope, VmRole } from "@dp-wasm/core";
import * as z from "zod";

import {
  CgroupDelegation,
  type CgroupLimits,
  type JobCgroup,
  type SandboxCgroup,
} from "./cgroup.ts";
import type { HostSandbox } from "./host.ts";
import type { Landlock } from "./landlock.ts";
import {
  resolveUsers,
  type SandboxUser,
  type UserAssignment,
  type UserId,
} from "./sandbox-users.ts";
import { UidAllocator } from "./uid-allocator.ts";

export const ConfineMode = z.enum(["auto", "cgroup", "none"]);
export type ConfineMode = z.infer<typeof ConfineMode>;

/** Parses a `--confine` value or `DP_WASM_CONFINE`. */
export function parseConfineMode(value: string): ConfineMode | undefined {
  const parsed = ConfineMode.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function fromEnvironment<T>(
  name: string,
  parse: (value: string) => T | undefined,
): T | undefined {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  const parsed = parse(value);
  if (parsed === undefined) throw new Error(`invalid ${name}: ${value}`);
  return parsed;
}

/** How host processes are confined. */
export interface Confinement {
  /**
   * The delegated cgroup and the CPUs each job may use (`null` without the
   * cpu controller), or why there is none.
   */
  cgroup: { root: string; jobCpus: number | null } | { unavailable: string };
  /** The users host processes run as, if switched. */
  users: UserAssignment | null;
  /** The Landlock ABI in use, or why it is unavailable. */
  landlock: Landlock;
}

const MiB = 1024 * 1024;
const BASE_MEMORY = 128 * MiB;

export interface ConfinerOptions {
  confine: ConfineMode;
  user: SandboxUser;
  /** Maximum Wasm memory of one VM, per role. */
  vmMemoryBytes: Readonly<Record<VmRole, number>>;
  /** Memory a VM needs besides its Wasm memory. */
  vmOverheadBytes: number;
  /** CPUs a job's host processes may use together. */
  jobCpus: number;
  log: (message: string) => void;
}

/** Decides and applies the confinement of host processes. */
export class Confiner {
  /** The users host processes run as, if switched. */
  readonly users: UserAssignment | null;
  readonly #options: ConfinerOptions;
  readonly #delegation: Promise<CgroupDelegation | { unavailable: string }>;
  readonly #uids: UidAllocator | null;

  /**
   * Throws if a setting is invalid, if `user` is `required` but switching
   * users isn't possible, or if it needs a range of uids outside the main
   * thread.
   */
  constructor(options: ConfinerOptions) {
    // Checked like a flag, wherever it comes from: a typo must not weaken it.
    if (!ConfineMode.safeParse(options.confine).success) {
      throw new Error(`invalid confinement: ${JSON.stringify(options.confine)}`);
    }
    this.#options = options;
    this.users = resolveUsers(options.user);
    // The uids handed out and the cgroup delegation are kept per process,
    // which worker threads don't share: their pools would take each other's
    // uids, and their sweeps each other's cgroups. One coordinator, on the
    // main thread, must own every pool that uses them.
    if (this.users?.kind === "range" && !isMainThread) {
      throw new Error(
        "sandbox users from a range can only be handed out on the main thread, " +
          "which must own every pool that uses them",
      );
    }
    this.#uids = this.users?.kind === "range" ? new UidAllocator(this.users.range) : null;
    this.#delegation =
      options.confine === "none"
        ? Promise.resolve({ unavailable: "disabled" })
        : !isMainThread
          ? Promise.resolve({ unavailable: "not on the main thread, which must own every pool" })
          : CgroupDelegation.acquire().then((result) => {
              if (!result.ok) return { unavailable: result.reason };
              for (const path of result.delegation.leftovers) {
                // Its processes keep their uids (see UidAllocator).
                options.log(`couldn't remove ${path}, which an earlier coordinator left behind`);
              }
              return result.delegation;
            });
  }

  /** Rejects if `confine: "cgroup"` was requested but no delegated cgroup is available. */
  async confinement(): Promise<Omit<Confinement, "landlock">> {
    const delegation = await this.#delegation;
    if (!(delegation instanceof CgroupDelegation)) {
      this.#requireCgroups(delegation.unavailable);
      return { cgroup: delegation, users: this.users };
    }
    const jobCpus = delegation.cpu ? this.#options.jobCpus : null;
    return { cgroup: { root: delegation.root, jobCpus }, users: this.users };
  }

  /** Where one job's host processes get their users and cgroups. */
  forJob(): JobSandbox {
    return new JobSandbox(this);
  }

  /** A cgroup for a new job, or `null` if host processes aren't confined. */
  async jobCgroup(): Promise<JobCgroup | null> {
    const delegation = await this.#delegation;
    if (!(delegation instanceof CgroupDelegation)) {
      this.#requireCgroups(delegation.unavailable);
      return null;
    }
    return delegation.createJob({ cpus: this.#options.jobCpus });
  }

  /** A cgroup for a new host process of a job, running VMs of `role` for `scope`. */
  hostCgroup(job: JobCgroup, role: VmRole, scope: ProcessScope): Promise<SandboxCgroup> {
    return job.create(role, limits(role, scope, this.#options));
  }

  /**
   * The user a new host process of `role` runs as, if switched: with a range,
   * one of its own, until {@link releaseUser}d.
   */
  async user(role: VmRole): Promise<UserId | undefined> {
    if (this.users?.kind === "role") return this.users.users[role];
    if (this.#uids === null) return undefined;
    const uid = await this.#uids.acquire();
    return { uid, gid: uid };
  }

  /** Gives back a user from the range, to be used again. */
  releaseUser(user: UserId): void {
    this.#uids?.release(user.uid);
  }

  /**
   * Kills anything left in a host process's cgroup (e.g. something an
   * escaped submission forked), reports an OOM kill, and removes the cgroup;
   * resolves whether it is gone.
   */
  async removeHostCgroup(cgroup: SandboxCgroup): Promise<boolean> {
    await cgroup.kill();
    if (await cgroup.oomKilled()) {
      this.#options.log(`a host process ran out of memory and was killed (${cgroup.path})`);
    }
    return cgroup.remove();
  }

  log(message: string): void {
    this.#options.log(message);
  }

  #requireCgroups(unavailable: string): void {
    if (this.#options.confine === "cgroup") {
      throw new Error(`cgroup confinement is not available: ${unavailable}`);
    }
  }
}

/** What a {@link JobSandbox} gets from its {@link Confiner}. */
export type JobConfiner = Pick<
  Confiner,
  "user" | "releaseUser" | "jobCgroup" | "hostCgroup" | "removeHostCgroup" | "log"
>;

/**
 * The users and cgroups of one job's host processes. The job's cgroup, which
 * limits their CPU together, is created with the first of their cgroups, and
 * removed once the job is {@link close}d and their cgroups are gone.
 */
export class JobSandbox implements HostSandbox {
  readonly #confiner: JobConfiner;
  #job: Promise<JobCgroup | null> | undefined;
  /** Host cgroups being created or not removed yet. */
  #hosts = 0;
  #closed = false;
  readonly #removed: Promise<void>;
  #resolveRemoved!: () => void;

  constructor(confiner: JobConfiner) {
    this.#confiner = confiner;
    this.#removed = new Promise((resolve) => {
      this.#resolveRemoved = resolve;
    });
  }

  user(role: VmRole): Promise<UserId | undefined> {
    return this.#confiner.user(role);
  }

  releaseUser(user: UserId): void {
    this.#confiner.releaseUser(user);
  }

  async cgroup(role: VmRole, scope: ProcessScope): Promise<SandboxCgroup | null> {
    if (this.#closed) throw new Error("the job is over");
    this.#hosts++;
    try {
      this.#job ??= this.#confiner.jobCgroup();
      const job = await this.#job;
      if (job === null) {
        this.#hostGone();
        return null;
      }
      return await this.#confiner.hostCgroup(job, role, scope);
    } catch (error) {
      this.#hostGone();
      throw error;
    }
  }

  async removeCgroup(cgroup: SandboxCgroup): Promise<boolean> {
    try {
      return await this.#confiner.removeHostCgroup(cgroup);
    } finally {
      this.#hostGone();
    }
  }

  /**
   * No more host processes will be started for the job. Resolves once its
   * cgroup is removed, after its host processes' cgroups.
   */
  close(): Promise<void> {
    if (this.#closed) return this.#removed;
    this.#closed = true;
    if (this.#hosts === 0) void this.#remove();
    return this.#removed;
  }

  #hostGone(): void {
    if (--this.#hosts === 0 && this.#closed) void this.#remove();
  }

  async #remove(): Promise<void> {
    const job = await this.#job?.catch(() => null);
    if (job != null) {
      await job.kill();
      if (!(await job.remove())) this.#confiner.log(`couldn't remove ${job.path}`);
    }
    this.#resolveRemoved();
  }
}

/**
 * A host process runs one VM at a time. One that runs a job's VMs one after
 * another holds two at once, since a disposed VM frees its memory only once
 * its threads have terminated, while the next one already runs.
 */
function limits(
  role: VmRole,
  scope: ProcessScope,
  { vmMemoryBytes, vmOverheadBytes }: ConfinerOptions,
): CgroupLimits {
  const vms = scope === "vm" ? 1 : 2;
  return {
    memoryBytes: vms * (vmMemoryBytes[role] + vmOverheadBytes) + BASE_MEMORY,
    // Threads count as well: about a dozen per VM.
    pids: 64 + 16 * vms,
  };
}
