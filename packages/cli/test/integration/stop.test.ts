/**
 * End-to-end: stopping `dp-grade` with a signal while it grades the example
 * assignment's submissions. Needs the cooked bundle (`npm run build:bundle`).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { JobResult } from "@dp-wasm/model";

const root = join(import.meta.dirname, "../../../..");
const example = join(root, "examples/elixir/fib");
const bundle = join(root, "packages/runtime-popcorn/bundle/index.mjs");
const main = join(root, "packages/cli/src/main.ts");

/** The children of process `pid`, from /proc. */
async function children(pid: number): Promise<number[]> {
  const found: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (ppid === pid) found.push(Number(entry));
  }
  return found;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface Stopped {
  code: number | null;
  stderr: string;
  results: JobResult[];
  /** Host processes that were running when the signal was sent and still are. */
  survivors: number[];
}

/**
 * Grades the example's submissions one at a time, and sends `signal` once
 * the first is graded: to the whole process group, as a terminal's Ctrl+C
 * does, or to the coordinator only.
 */
async function gradeAndStop(
  dir: string,
  signal: NodeJS.Signals,
  target: "group" | "coordinator",
): Promise<Stopped> {
  const out = join(dir, `${signal}-${target}.json`);
  const child = spawn(
    process.execPath,
    ["--conditions=source", main, example, join(example, "submissions"), "-j", "1", "-o", out],
    // A process group of its own, like a terminal's foreground job.
    { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env } },
  );
  const pid = child.pid ?? 0;
  let stderr = "";
  let hosts: number[] = [];
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    const first = !stderr.includes(" graded ");
    stderr += chunk;
    if (first && stderr.includes(" graded ")) {
      void children(pid).then((found) => {
        hosts = found;
        process.kill(target === "group" ? -pid : pid, signal);
      });
    }
  });
  const code = await exited;
  // Give processes that only lost their channel a moment to exit.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const results = existsSync(out) ? (JSON.parse(await readFile(out, "utf8")) as JobResult[]) : [];
  return { code, stderr, results, survivors: hosts.filter(alive) };
}

void describe(
  "stopping dp-grade",
  {
    skip:
      (!existsSync(bundle) && "run npm run build:bundle first") ||
      (process.platform !== "linux" && "Linux only"),
  },
  () => {
    let dir: string;
    before(async () => {
      dir = await mkdtemp(join(tmpdir(), "dp-wasm-stop-"));
    });
    after(() => rm(dir, { recursive: true, force: true }));

    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      for (const target of ["group", "coordinator"] as const) {
        void it(`stops on ${signal} to the ${target}, writing the results so far`, async () => {
          const stopped = await gradeAndStop(dir, signal, target);
          assert.equal(stopped.code, code, stopped.stderr);
          assert.match(stopped.stderr, new RegExp(`${signal}: stopping the sandbox processes`));
          assert.match(stopped.stderr, /stopped: \d of 5 submissions were not graded/);
          // The first submission's result, at least, and none cut off.
          assert.ok(stopped.results.length >= 1 && stopped.results.length < 5);
          assert.ok(stopped.results.every((r) => r.status !== "infrastructure_error"));
          assert.deepEqual(stopped.survivors, []);
        });
      }
    }
  },
);
