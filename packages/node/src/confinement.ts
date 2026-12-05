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
export type SandboxUser = "auto" | "required" | "none" | SandboxUsers;

/** Parses a `--confine` value or `DP_WASM_CONFINE`. */
export function parseConfineMode(value: string): ConfineMode | undefined {
  return value === "auto" || value === "cgroup" || value === "none" ? value : undefined;
}

/**
 * Parses a `--sandbox-user` value or `DP_WASM_SANDBOX_USER`: `auto`,
 * `required`, `none`, or the students' and the graders' users as
 * `<uid>[:<gid>],<uid>[:<gid>]`, which must differ.
 */
export function parseSandboxUser(value: string): SandboxUser | undefined {
  if (value === "auto" || value === "required" || value === "none") return value;
  const [student, grader, ...rest] = value.split(",").map(parseUserId);
  if (student === undefined || grader === undefined || rest.length > 0) return undefined;
  if (student.uid === grader.uid) return undefined;
  return { student, grader };
}

function parseUserId(value: string): UserId | undefined {
  const match = /^(\d+)(?::(\d+))?$/.exec(value.trim());
  if (match === null) return undefined;
  const uid = Number(match[1]);
  return { uid, gid: match[2] === undefined ? uid : Number(match[2]) };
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
  /** The users host processes run as, per role, if switched. */
  users: SandboxUsers | null;
}

const MiB = 1024 * 1024;
const BASE_MEMORY = 128 * MiB;
/** Default users: `nobody` for students, the id below it for graders. */
const DEFAULT_USERS: SandboxUsers = {
  student: { uid: 65534, gid: 65534 },
  grader: { uid: 65533, gid: 65533 },
};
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
  /** The users host processes run as, per role, if switched. */
  readonly users: SandboxUsers | null;
  readonly #options: ConfinerOptions;
  readonly #delegation: Promise<CgroupDelegation | { unavailable: string }>;

  /** Throws if `user` is `required` but switching users isn't possible. */
  constructor(options: ConfinerOptions) {
    this.#options = options;
    this.users = resolveUsers(options.user);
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

  /** Removes the cgroup of a host process that exited, reporting an OOM kill. */
  async release(cgroup: SandboxCgroup): Promise<void> {
    if (await cgroup.oomKilled()) {
      this.#options.log(`a host process ran out of memory and was killed (${cgroup.path})`);
    }
    await cgroup.remove();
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

function resolveUsers(user: SandboxUser): SandboxUsers | null {
  switch (user) {
    case "none":
      return null;
    case "auto":
      return canSwitchUser() ? DEFAULT_USERS : null;
    case "required":
      if (!canSwitchUser()) {
        throw new Error(
          "switching the sandbox user requires running as root with CAP_SETUID and CAP_SETGID",
        );
      }
      return DEFAULT_USERS;
    default:
      return user;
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
