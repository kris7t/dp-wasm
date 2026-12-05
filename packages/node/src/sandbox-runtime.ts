/**
 * What a sandbox host process requires of the Node runtime it runs on.
 */

/**
 * The oldest Node a host process runs on: its permission model denies
 * network access since Node 25 (and 26 is the LTS line). Older versions
 * answer `has("net")` with `false` too, for a scope they don't know, so the
 * permission check alone can't tell.
 */
export const MIN_NODE_MAJOR = 26;

/** The part of `process.permission` this checks. */
export interface Permission {
  has(scope: string): boolean;
}

/**
 * Why a host process must not run on this runtime, or `null` if it may: Node
 * must be recent enough to deny network access under its permission model,
 * and the process must have been started with that model and without
 * `--allow-net`.
 */
export function sandboxRuntimeProblem(
  version: string,
  permission: Permission | undefined,
): string | null {
  const major = Number(version.split(".")[0]);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    return `Node ${version} can't deny network access; host processes need Node ${String(MIN_NODE_MAJOR)} or later`;
  }
  if (permission === undefined) return "Node's permission model is not enabled";
  try {
    if (permission.has("net")) return "network access is allowed (--allow-net)";
  } catch (error) {
    return `checking the network permission failed: ${String(error)}`;
  }
  return null;
}
