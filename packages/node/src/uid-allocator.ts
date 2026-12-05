/**
 * Handing out uids from a range to host processes, one each, checked against
 * the processes actually running.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { UidRange } from "./sandbox-users.ts";

/** Uids that pools of this process handed out and haven't given back. */
const HANDED_OUT = new Set<number>();

export interface UidAllocatorOptions {
  /** Uids handed out and not yet given back, shared by all allocators of the process. */
  handedOut?: Set<number>;
  /** The uids of running processes (see {@link runningUids}). */
  running?: () => Promise<ReadonlySet<number>>;
}

/**
 * Hands out uids from a range, in order, wrapping around, never one that is
 * handed out (by any allocator of this process, as ranges may overlap) or
 * that a running process has: the system, not bookkeeping, has the last word,
 * so that processes this coordinator doesn't know about keep their uids, e.g.
 * ones an earlier coordinator left behind (it crashed, and couldn't stop them).
 */
export class UidAllocator {
  readonly #range: UidRange;
  readonly #handedOut: Set<number>;
  readonly #running: () => Promise<ReadonlySet<number>>;
  #next: number;

  constructor(range: UidRange, options: UidAllocatorOptions = {}) {
    this.#range = range;
    this.#handedOut = options.handedOut ?? HANDED_OUT;
    this.#running = options.running ?? (() => runningUids());
    this.#next = range.first;
  }

  async acquire(): Promise<number> {
    const running = await this.#running();
    const { first, last } = this.#range;
    const size = last - first + 1;
    for (let i = 0; i < size; i++) {
      const uid = first + ((this.#next - first + i) % size);
      if (!this.#handedOut.has(uid) && !running.has(uid)) {
        this.#handedOut.add(uid);
        this.#next = uid === last ? first : uid + 1;
        return uid;
      }
    }
    throw new Error(`every sandbox uid from ${String(first)} to ${String(last)} is in use`);
  }

  /** Gives back a uid, once nothing of its last process can remain. */
  release(uid: number): void {
    this.#handedOut.delete(uid);
  }
}

/** Status files read at once, well below the usual limit of open files. */
const SCAN_BATCH = 64;

/**
 * The uids (real, effective, saved and filesystem) of every process in this
 * one's PID namespace, from `/proc`. Rejects unless it can see them all: a
 * uid it missed could be handed out while its process lives. So `proc` must
 * be a proc filesystem that hides nothing (no `hidepid`), hence Linux, and
 * only a process that is gone meanwhile may be skipped; any other failure to
 * read one (e.g. no permission, too many open files) is an error.
 */
export async function runningUids(proc = "/proc"): Promise<Set<number>> {
  if (process.platform !== "linux") {
    throw scanFailed(`no /proc to list processes on ${process.platform}`);
  }
  const mountinfo = await readFile(join(proc, "self/mountinfo"), "utf8").catch((error: unknown) => {
    throw scanFailed(error);
  });
  const problem = incompleteProc(mountinfo, proc);
  if (problem !== null) throw scanFailed(problem);
  const entries = await readdir(proc).catch((error: unknown) => {
    throw scanFailed(error);
  });

  const uids = new Set<number>();
  const pids = entries.filter((entry) => /^\d+$/.test(entry));
  for (let i = 0; i < pids.length; i += SCAN_BATCH) {
    await Promise.all(
      pids.slice(i, i + SCAN_BATCH).map(async (pid) => {
        const path = join(proc, pid, "status");
        let status: string;
        try {
          status = await readFile(path, "utf8");
        } catch (error) {
          // A process that is gone meanwhile has no uid any more.
          if (code(error) === "ENOENT" || code(error) === "ESRCH") return;
          throw scanFailed(error);
        }
        const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
        if (ids === null) throw scanFailed(`${path} has no Uid line`);
        for (const uid of ids.slice(1)) uids.add(Number(uid));
      }),
    );
  }
  return uids;
}

/**
 * Why `proc` may not show every process, if it may not: the mount on top
 * there must be a proc filesystem without `hidepid`, which hides processes
 * of other users. Mounts stacked at the same point form a chain, each the
 * parent of the next (by mount id, not by the order of the lines); anything
 * else is ambiguous, hence refused.
 */
function incompleteProc(mountinfo: string, proc: string): string | null {
  const mounts: { id: string; parent: string; type: string; options: string }[] = [];
  for (const line of mountinfo.split("\n")) {
    // Mount id, parent id, device, root and mount point come first; after
    // " - " come the type, source and options.
    const [fields, rest] = line.split(" - ");
    const [id, parent, , , point] = fields?.split(" ") ?? [];
    if (point !== proc || id === undefined || parent === undefined || rest === undefined) continue;
    const [type = "", , options = ""] = rest.split(" ");
    mounts.push({ id, parent, type, options });
  }
  if (mounts.length === 0) return `nothing is mounted at ${proc}`;
  const tops = mounts.filter((mount) => !mounts.some((other) => other.parent === mount.id));
  const top = tops[0];
  if (top === undefined || tops.length > 1 || !isChain(mounts, top)) {
    return `the mounts at ${proc} are ambiguous`;
  }
  if (top.type !== "proc") return `${proc} is not a proc filesystem`;
  const hidepid = /(?:^|,)(hidepid=[^,]+)/.exec(top.options)?.[1];
  return hidepid === undefined || hidepid === "hidepid=0" || hidepid === "hidepid=off"
    ? null
    : `${proc} is mounted with ${hidepid}`;
}

interface MountIds {
  id: string;
  parent: string;
}

/** Whether following parents down from `top` passes through every one of `mounts`. */
function isChain(mounts: MountIds[], top: MountIds): boolean {
  const passed = new Set([top.id]);
  for (let mount = top; ;) {
    const below = mounts.find((other) => other.id === mount.parent);
    if (below === undefined || passed.has(below.id)) break;
    passed.add(below.id);
    mount = below;
  }
  return passed.size === mounts.length;
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function scanFailed(cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(`can't tell which sandbox uids are free: ${reason}`, { cause });
}
