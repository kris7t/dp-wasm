/** Node facilities used by the coordinator to start and supervise a host. */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import { systemClock } from "@dp-wasm/core";

import type { HostEnvironment, HostLaunch, HostChild } from "./host.ts";
import { CHANNEL_FD, streamChannel } from "./ipc-channel.ts";
import { type Landlock, probeLandlock } from "./landlock.ts";
import { DISABLED_FEATURES } from "./sandbox-runtime.ts";
import type { UserId } from "./sandbox-users.ts";

export const nodeHost: HostEnvironment = {
  clock: systemClock,
  heartbeat(ms, handler) {
    const timer = setInterval(handler, ms);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  },
  spawn: spawnHost,
};

function spawnHost(
  launch: HostLaunch,
  user: UserId | undefined,
  landlock: Landlock | undefined,
): HostChild | { failed: Promise<never> } {
  const args = [
    "--permission",
    // VMs run in worker threads; the permission model applies there too.
    "--allow-worker",
    ...launch.readPaths.map((path) => `--allow-fs-read=${join(path, "*")}`),
    "--disallow-code-generation-from-strings",
    // A signal must not start the inspector (Node refuses it under the
    // permission model, but that is incidental).
    "--disable-sigusr1",
    ...DISABLED_FEATURES,
    "--no-warnings",
    ...conditionFlags(),
    fileURLForSibling("host-process"),
  ];
  const helper = landlock?.helper;
  const useLandlock = landlock !== undefined && "abi" in landlock;
  let child: ChildProcess;
  try {
    child = spawn(
      helper ?? process.execPath,
      helper ? sandboxArgs(launch.readPaths, args, useLandlock) : args,
      {
        // The host process reads stdin and writes to the pipe at CHANNEL_FD (3).
        stdio: ["pipe", "ignore", launch.inheritStderr ? "inherit" : "ignore", "pipe"],
        // Not the coordinator's, which may hold assignments and submissions:
        // VM threads may read their working directory (see host-process.ts).
        cwd: import.meta.dirname,
        env: {},
        ...(user ?? {}),
      },
    );
  } catch (error) {
    throw notStarted(error);
  }
  // Failed signals are reported as errors; without a listener they would throw.
  child.on("error", () => undefined);
  if (child.pid === undefined) {
    return {
      failed: once(child, "error").then(([error]) => {
        throw notStarted(error);
      }),
    };
  }
  return {
    pid: child.pid,
    kill: () => {
      child.kill("SIGKILL");
    },
    onExit(handler) {
      child.once("exit", handler);
    },
    connect(options) {
      const input = child.stdio[CHANNEL_FD];
      if (!(input instanceof Readable) || child.stdin === null) {
        throw new Error("no channel to the host process");
      }
      return streamChannel(input, child.stdin, options);
    },
  };
}

function notStarted(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`the host process didn't start: ${message}`, { cause: error });
}

/** Checks that Node starts through the helper before launching hosts. */
export async function checkHostLandlock(readPaths: string[]): Promise<Landlock> {
  const landlock = await probeLandlock();
  if (landlock.helper !== undefined) {
    await promisify(execFile)(
      landlock.helper,
      sandboxArgs(readPaths, ["--eval", ""], "abi" in landlock),
      { env: {}, timeout: 10_000 },
    );
  }
  return landlock;
}

function sandboxArgs(readPaths: string[], nodeArgs: string[], useLandlock: boolean): string[] {
  return [
    "sandbox-exec",
    ...(useLandlock ? readPaths.flatMap((path) => ["--read", path]) : ["--no-landlock"]),
    "--",
    process.execPath,
    ...nodeArgs,
  ];
}

/** Path of a module next to this one, as source (`.ts`) or built (`.js`). */
function fileURLForSibling(name: string): string {
  const extension = import.meta.filename.endsWith(".ts") ? ".ts" : ".js";
  return join(import.meta.dirname, `${name}${extension}`);
}

/** `--conditions` flags of this process, so children resolve packages the same way. */
function conditionFlags(): string[] {
  const flags: string[] = [];
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--conditions=")) flags.push(arg);
    else if ((arg === "--conditions" || arg === "-C") && argv[i + 1] !== undefined) {
      flags.push(`--conditions=${argv[++i] ?? ""}`);
    }
  }
  return flags;
}

/** The nearest ancestor directory of this module that contains `node_modules`. */
export function installationRoot(): string {
  let dir = import.meta.dirname;
  for (;;) {
    if (existsSync(join(dir, "node_modules"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return import.meta.dirname;
    dir = parent;
  }
}

export function defaultHostReadPaths(): string[] {
  const root = installationRoot();
  const packages = join(root, "packages");
  return [existsSync(packages) ? packages : import.meta.dirname, join(root, "node_modules")].filter(
    (path) => existsSync(path),
  );
}
