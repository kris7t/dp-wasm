/**
 * The Node host's API: assignments, and a pool of sandbox host processes
 * with its confinement settings. How the pool spawns, confines and talks to
 * its processes is internal: in particular, cgroups and uids are managed per
 * process, by pools on the main thread (see `Confiner`), which nothing else
 * may bypass.
 */
export { jobSpec, loadAssignment } from "./assignment.ts";
export type { Assignment, LoadAssignmentOptions } from "./assignment.ts";
export { ProcessPool } from "./process-pool.ts";
export type { ProcessPoolOptions } from "./process-pool.ts";
export { parseConfineMode } from "./confinement.ts";
export type { ConfineMode, Confinement } from "./confinement.ts";
export { DEFAULT_UID_RANGE, parseSandboxUser } from "./sandbox-users.ts";
export type {
  SandboxUser,
  SandboxUsers,
  UidRange,
  UserAssignment,
  UserId,
} from "./sandbox-users.ts";
