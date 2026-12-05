/**
 * How host processes are confined: cgroups (delegation, per-host limits and
 * cleanup) and the unprivileged users they run as (see `sandbox-users.ts`
 * and `uid-allocator.ts`).
 */
import { isMainThread } from "node:worker_threads";

import type { VmRole } from "@dp-wasm/core";
import * as z from "zod";

import { CgroupDelegation, type CgroupLimits, type SandboxCgroup } from "./cgroup.ts";
import type { HostCapacity, HostSandbox } from "./host.ts";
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
  /** The delegated cgroup, or why there is none. */
  cgroup: { root: string } | { unavailable: string };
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
  vmMemoryBytes: Record<VmRole, number>;
  /** Memory a VM needs besides its Wasm memory. */
  vmOverheadBytes: number;
  log: (message: string) => void;
}

/** Decides and applies the confinement of host processes. */
export class Confiner implements HostSandbox {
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
    return { cgroup: { root: delegation.root }, users: this.users };
  }

  /** A cgroup for a new host process, or `null` if host processes aren't confined. */
  async cgroup(role: VmRole, capacity: HostCapacity): Promise<SandboxCgroup | null> {
    const delegation = await this.#delegation;
    if (!(delegation instanceof CgroupDelegation)) {
      this.#requireCgroups(delegation.unavailable);
      return null;
    }
    return delegation.create(limits(role, capacity, this.#options));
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
  async removeCgroup(cgroup: SandboxCgroup): Promise<boolean> {
    await cgroup.kill();
    if (await cgroup.oomKilled()) {
      this.#options.log(`a host process ran out of memory and was killed (${cgroup.path})`);
    }
    return cgroup.remove();
  }

  #requireCgroups(unavailable: string): void {
    if (this.#options.confine === "cgroup") {
      throw new Error(`cgroup confinement is not available: ${unavailable}`);
    }
  }
}

/**
 * A host process runs one VM at a time, but a disposed VM frees its memory
 * only once its threads have terminated, while the next one already runs;
 * next to those two, it keeps its warm (or prewarmed) VMs.
 */
function limits(
  role: VmRole,
  { warm, prewarm }: HostCapacity,
  { vmMemoryBytes, vmOverheadBytes }: ConfinerOptions,
): CgroupLimits {
  const vms = 2 + Math.max(warm, prewarm === undefined ? 0 : 1);
  return {
    memoryBytes: vms * (vmMemoryBytes[role] + vmOverheadBytes) + BASE_MEMORY,
    // Threads count as well: about a dozen per VM.
    pids: 64 + 16 * vms,
    // Graders keep running smoothly when students saturate the CPUs.
    cpuWeight: role === "grader" ? 200 : 100,
  };
}
