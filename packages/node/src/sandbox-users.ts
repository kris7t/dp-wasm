/**
 * Who sandbox host processes run as: the settings, and whether this process
 * may switch users at all.
 */
import { readFileSync } from "node:fs";

import type { VmRole } from "@dp-wasm/core";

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

const CAP_SETGID = 6n;
const CAP_SETUID = 7n;

/**
 * The users host processes run as, for a setting (`null`: this process's).
 * Throws if it is `required` but switching users isn't possible, and if host
 * processes would run as root, whatever the setting: an escape from the
 * sandbox would then have the machine (or the container).
 */
export function resolveUsers(
  user: SandboxUser,
  asRoot: boolean = process.getuid?.() === 0,
): UserAssignment | null {
  const users = chooseUsers(user, asRoot);
  if (users === null && asRoot) {
    throw new Error(
      "host processes don't run as root: give them users of their own (on Linux, " +
        "with CAP_SETUID and CAP_SETGID; elsewhere, fixed ones as " +
        "<uid>[:<gid>],<uid>[:<gid>]), or run as another user",
    );
  }
  return users;
}

function chooseUsers(user: SandboxUser, asRoot: boolean): UserAssignment | null {
  switch (user) {
    case "none":
      return null;
    case "auto":
      return canSwitchUser(asRoot) ? { kind: "range", range: DEFAULT_UID_RANGE } : null;
    case "required":
      if (!canSwitchUser(asRoot)) {
        throw new Error(
          "switching the sandbox user requires running on Linux as root with CAP_SETUID and CAP_SETGID",
        );
      }
      return { kind: "range", range: DEFAULT_UID_RANGE };
    default:
      return "first" in user ? { kind: "range", range: user } : { kind: "role", users: user };
  }
}

/**
 * Whether this process may start processes as users of a range: it must be
 * root with `CAP_SETUID` and `CAP_SETGID`, which a container may have
 * dropped, and on Linux, where it can tell which uids are free (see
 * `runningUids`).
 */
function canSwitchUser(asRoot: boolean): boolean {
  if (process.platform !== "linux" || !asRoot) return false;
  const status = readFileSync("/proc/self/status", "utf8");
  const effective = /^CapEff:\s*([0-9a-f]+)$/m.exec(status)?.[1];
  if (effective === undefined) return true;
  const capabilities = BigInt(`0x${effective}`);
  return [CAP_SETGID, CAP_SETUID].every((bit) => ((capabilities >> bit) & 1n) === 1n);
}
