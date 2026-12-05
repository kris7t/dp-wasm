/**
 * How host processes are confined: cgroups (delegation, per-host limits and
 * cleanup) and the unprivileged users they run as.
 */
import { readFileSync } from "node:fs";

import type { VmRole } from "@dp-wasm/core";

import { CgroupDelegation, type CgroupLimits, type SandboxCgroup } from "./cgroup.ts";
import type { HostCapacity } from "./host.ts";

export type ConfineMode = "auto" | "cgroup" | "none";
export interface UserId {
  uid: number;
  gid: number;
}
export type SandboxUsers = Record<VmRole, UserId>;
/** Uids to give host processes, each its own (with the same gid). */
export interface UidRange {
  first: number;
  last: number;
}
export type SandboxUser = "auto" | "required" | "none" | SandboxUsers | UidRange;

/** The users host processes run as: fixed ones per role, or one of its own for each. */
export type UserAssignment =
  { kind: "role"; users: SandboxUsers } | { kind: "range"; range: UidRange };

/**
 * The default range for `auto` and `required`: a high, unusual block, away
 * from the ids of system and regular users and the usual subordinate id
 * ranges (from 100000), since outside a container these ids are the host's.
 */
export const DEFAULT_UID_RANGE: Readonly<UidRange> = Object.freeze({
  first: 2_000_000_000,
  last: 2_000_999_999,
});
// Node's spawn takes ids up to 2^31 - 1.
const MAX_ID = 2_147_483_647;

/** Parses a `--confine` value or `DP_WASM_CONFINE`. */
export function parseConfineMode(value: string): ConfineMode | undefined {
  return value === "auto" || value === "cgroup" || value === "none" ? value : undefined;
}

/**
 * Parses a `--sandbox-user` value or `DP_WASM_SANDBOX_USER`: `auto`,
 * `required`, `none`, a range of uids as `<first>-<last>`, or the students'
 * and the graders' users as `<uid>[:<gid>],<uid>[:<gid>]`, which must differ.
 * Root (0) is never a sandbox user.
 */
export function parseSandboxUser(value: string): SandboxUser | undefined {
  if (value === "auto" || value === "required" || value === "none") return value;
  const range = /^(\d+)-(\d+)$/.exec(value.trim());
  if (range !== null) {
    const [first, last] = [Number(range[1]), Number(range[2])];
    return first >= 1 && first <= last && last <= MAX_ID ? { first, last } : undefined;
  }
  const [student, grader, ...rest] = value.split(",").map(parseUserId);
  if (student === undefined || grader === undefined || rest.length > 0) return undefined;
  if (student.uid === grader.uid) return undefined;
  return { student, grader };
}

function parseUserId(value: string): UserId | undefined {
  const match = /^(\d+)(?::(\d+))?$/.exec(value.trim());
  if (match === null) return undefined;
  const uid = Number(match[1]);
  const gid = match[2] === undefined ? uid : Number(match[2]);
  return uid >= 1 && uid <= MAX_ID && gid >= 1 && gid <= MAX_ID ? { uid, gid } : undefined;
}

/**
 * Hands out uids from a range, in order, wrapping around, never one still in
 * use: a uid is released only once nothing of its last process can remain.
 */
export class UidAllocator {
  readonly #range: UidRange;
  readonly #inUse = new Set<number>();
  #next: number;

  constructor(range: UidRange) {
    this.#range = range;
    this.#next = range.first;
  }

  acquire(): number {
    const { first, last } = this.#range;
    const size = last - first + 1;
    for (let i = 0; i < size; i++) {
      const uid = first + ((this.#next - first + i) % size);
      if (!this.#inUse.has(uid)) {
        this.#inUse.add(uid);
        this.#next = uid === last ? first : uid + 1;
        return uid;
      }
    }
    throw new Error(`every sandbox uid from ${String(first)} to ${String(last)} is in use`);
  }

  release(uid: number): void {
    this.#inUse.delete(uid);
  }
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

/** How host processes are confined, as determined by {@link Confiner.confinement}. */
export interface Confinement {
  /** The delegated cgroup, or why there is none. */
  cgroup: { root: string } | { unavailable: string };
  /** The users host processes run as, if switched. */
  users: UserAssignment | null;
}

const MiB = 1024 * 1024;
const BASE_MEMORY = 128 * MiB;
const CAP_SETGID = 6n;
const CAP_SETUID = 7n;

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
export class Confiner {
  /** The users host processes run as, if switched. */
  readonly users: UserAssignment | null;
  readonly #options: ConfinerOptions;
  readonly #delegation: Promise<CgroupDelegation | { unavailable: string }>;
  readonly #uids: UidAllocator | null;

  /** Throws if `user` is `required` but switching users isn't possible. */
  constructor(options: ConfinerOptions) {
    this.#options = options;
    this.users = resolveUsers(options.user);
    this.#uids = this.users?.kind === "range" ? new UidAllocator(this.users.range) : null;
    this.#delegation =
      options.confine === "none"
        ? Promise.resolve({ unavailable: "disabled" })
        : CgroupDelegation.acquire().then((result) =>
            result.ok ? result.delegation : { unavailable: result.reason },
          );
  }

  /** Rejects if `confine: "cgroup"` was requested but no delegated cgroup is available. */
  async confinement(): Promise<Confinement> {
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
   * one of its own, until {@link release}d.
   */
  user(role: VmRole): UserId | undefined {
    if (this.users?.kind === "role") return this.users.users[role];
    if (this.#uids === null) return undefined;
    const uid = this.#uids.acquire();
    return { uid, gid: uid };
  }

  /**
   * Cleans up after a host process that exited: kills anything left in its
   * cgroup (e.g. something an escaped submission forked), reports an OOM
   * kill, and removes the cgroup. Its uid may then be used again; if the
   * cgroup can't be removed, something of it may remain, so the uid isn't.
   */
  async release(cgroup: SandboxCgroup | null, user: UserId | undefined): Promise<void> {
    let empty = true;
    if (cgroup !== null) {
      await cgroup.kill();
      if (await cgroup.oomKilled()) {
        this.#options.log(`a host process ran out of memory and was killed (${cgroup.path})`);
      }
      empty = await cgroup.remove();
    }
    if (user !== undefined && empty) this.#uids?.release(user.uid);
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

function resolveUsers(user: SandboxUser): UserAssignment | null {
  switch (user) {
    case "none":
      return null;
    case "auto":
      return canSwitchUser() ? { kind: "range", range: DEFAULT_UID_RANGE } : null;
    case "required":
      if (!canSwitchUser()) {
        throw new Error(
          "switching the sandbox user requires running as root with CAP_SETUID and CAP_SETGID",
        );
      }
      return { kind: "range", range: DEFAULT_UID_RANGE };
    default:
      return "first" in user ? { kind: "range", range: user } : { kind: "role", users: user };
  }
}

/**
 * Whether this process may start processes as another user: it must be root
 * with `CAP_SETUID` and `CAP_SETGID`, which a container may have dropped.
 */
function canSwitchUser(): boolean {
  if (process.getuid?.() !== 0) return false;
  if (process.platform !== "linux") return true;
  const status = readFileSync("/proc/self/status", "utf8");
  const effective = /^CapEff:\s*([0-9a-f]+)$/m.exec(status)?.[1];
  if (effective === undefined) return true;
  const capabilities = BigInt(`0x${effective}`);
  return [CAP_SETGID, CAP_SETUID].every((bit) => ((capabilities >> bit) & 1n) === 1n);
}
