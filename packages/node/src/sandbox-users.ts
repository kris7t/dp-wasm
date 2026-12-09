/**
 * Who sandbox host processes run as: the settings, and whether this process
 * may switch users at all.
 */
import { readFileSync } from "node:fs";

import * as z from "zod";

// Node's spawn takes ids up to 2^31 - 1. Root (0) is never a sandbox user.
const MAX_ID = 2_147_483_647;
const Id = z.int().min(1).max(MAX_ID);

export const UserId = z.strictObject({ uid: Id, gid: Id });
export type UserId = z.infer<typeof UserId>;

/** Fixed users for students and graders, which must differ. */
export const SandboxUsers = z
  .strictObject({ student: UserId, grader: UserId })
  .refine((users) => users.student.uid !== users.grader.uid, {
    error: "the students' and the graders' users must differ",
  });
export type SandboxUsers = z.infer<typeof SandboxUsers>;

/** Uids to give host processes, each its own (with the same gid). */
export const UidRange = z
  .strictObject({ first: Id, last: Id })
  .refine((range) => range.first <= range.last, {
    error: "a range must not end before it starts",
  });
export type UidRange = z.infer<typeof UidRange>;

/**
 * The `user` setting of a pool, checked wherever it comes from: a flag, the
 * environment, or an embedding service's options (so those take its input,
 * see {@link resolveUsers}).
 */
export const SandboxUser = z.union([z.enum(["auto", "required", "none"]), UidRange, SandboxUsers]);
export type SandboxUser = z.infer<typeof SandboxUser>;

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
/**
 * Parses a `--sandbox-user` value or `DP_WASM_SANDBOX_USER`: `auto`,
 * `required`, `none`, a range of uids as `<first>-<last>`, or the students'
 * and the graders' users as `<uid>[:<gid>],<uid>[:<gid>]`, which must differ.
 * Root (0) is never a sandbox user.
 */
export function parseSandboxUser(value: string): SandboxUser | undefined {
  const parsed = SandboxUser.safeParse(fromString(value));
  return parsed.success ? parsed.data : undefined;
}

/** The setting a string spells, to be checked by {@link SandboxUser}. */
function fromString(value: string): unknown {
  const range = /^(\d+)-(\d+)$/.exec(value.trim());
  if (range !== null) return { first: Number(range[1]), last: Number(range[2]) };
  const ids = value.split(",").map((id) => /^(\d+)(?::(\d+))?$/.exec(id.trim()));
  if (ids.length !== 2) return value;
  const [student, grader] = ids.map((match) =>
    match === null ? null : { uid: Number(match[1]), gid: Number(match[2] ?? match[1]) },
  );
  return { student, grader };
}

const CAP_SETGID = 6n;
const CAP_SETUID = 7n;

/**
 * The users host processes run as, for a setting (`null`: this process's).
 * Throws if the setting is invalid, if it is `required` but switching users
 * isn't possible, and if host processes would run as root, whatever the
 * setting: an escape from the sandbox would then have the machine (or the
 * container). This process counts as root if its real or its effective uid
 * is 0.
 */
export function resolveUsers(
  setting: z.input<typeof SandboxUser>,
  asRoot: boolean = process.getuid?.() === 0 || process.geteuid?.() === 0,
): UserAssignment | null {
  const parsed = SandboxUser.safeParse(setting);
  if (!parsed.success) {
    throw new Error(`invalid sandbox user: ${z.prettifyError(parsed.error)}`);
  }
  const users = chooseUsers(parsed.data, asRoot);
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
