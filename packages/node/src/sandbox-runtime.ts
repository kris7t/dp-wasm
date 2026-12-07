/**
 * What a sandbox host process requires of the Node runtime it runs on, and
 * of the user it runs as.
 */

/**
 * The oldest Node a host process runs on: its permission model denies
 * network access since Node 25 (and 26 is the LTS line). Older versions
 * answer `has("net")` with `false` too, for a scope they don't know, so the
 * permission check alone can't tell.
 */
export const MIN_NODE_MAJOR = 26;

/**
 * Node options that leave out what nothing in a host process needs, for the
 * process and the threads it starts (whose options replace the process's):
 * native code reachable from JS (`node:ffi`, which the permission model also
 * guards; `node:sqlite`; addons) and the `WebSocket` client.
 */
export const DISABLED_FEATURES: readonly string[] = [
  "--no-experimental-ffi",
  "--no-experimental-sqlite",
  "--no-experimental-websocket",
  "--no-addons",
];

/** The part of `process.permission` this checks. */
export interface Permission {
  has(scope: string): boolean;
}

/** The ids of the user a process runs as (`undefined` where there are none, on Windows). */
export interface ProcessIds {
  uid: number | undefined;
  euid: number | undefined;
}

/**
 * Why a host process must not run on this runtime, or `null` if it may: Node
 * must be recent enough to deny network access under its permission model,
 * the process must have been started with that model, without
 * `--allow-net` and unable to compile code from strings (see
 * {@link compilesStrings}), and not as root, neither its real nor its
 * effective user (the coordinator never starts one so, but a mistake
 * elsewhere must not give VMs root).
 */
export function sandboxRuntimeProblem(
  version: string,
  permission: Permission | undefined,
  ids: ProcessIds,
  compilesStrings: boolean,
): string | null {
  if (ids.uid === 0 || ids.euid === 0) return "it runs as root";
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
  if (compilesStrings) {
    return "it can compile code from strings (needs --disallow-code-generation-from-strings)";
  }
  return null;
}

/**
 * Whether this process can compile code from strings: `eval`, `Function`.
 * Popcorn evaluates JS that Elixir sends it this way, which the adapter
 * refuses, and nothing in a VM's worker needs it. V8 applies
 * `--disallow-code-generation-from-strings` to every thread.
 */
export function compilesStrings(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function("");
    return true;
  } catch {
    return false;
  }
}
