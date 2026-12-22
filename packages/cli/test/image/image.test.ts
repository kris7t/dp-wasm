/**
 * Smoke test of the container image: runs it the way the README documents,
 * so that the entrypoint's cgroup remount and AppArmor profile restoration
 * are exercised for real. Needs Docker on a host with cgroup v2; the image is
 * named by `DP_WASM_IMAGE` (e.g. `npm run test:image` with
 * `DP_WASM_IMAGE=dp-wasm:ci`), and the test is skipped without it.
 * `DP_WASM_SANDBOX` names the directory of the sandbox files built with the
 * image, to check that they run the packages it bundles.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { GradingPackageManifest, SandboxManifest } from "@dp-wasm/browser";
import { JobResult } from "@dp-wasm/model";
import * as z from "zod";

const image = process.env["DP_WASM_IMAGE"];
const sandboxDir = process.env["DP_WASM_SANDBOX"];
const examples = join(import.meta.dirname, "../../../../examples");
const fibExample = join(examples, "elixir/fib");
/** For Docker before 28: the entrypoint remounts the cgroups itself. */
const CONFINED = ["--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined"];
/** For Docker 28 and later, with only the capabilities the grader needs. */
const WRITABLE_CGROUPS = [
  "--security-opt",
  "writable-cgroups=true",
  "--cap-drop",
  "ALL",
  ...["--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL"],
];
const USERS = ", each sandbox process as a user of its own \\(uids 2000000000-2000999999\\)";
const LANDLOCK = ", Landlock ABI [1-9][0-9]*$";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Grades `submissions` of the example assignment in a fresh container. */
async function grade(
  options: string[],
  submissions: string,
  assignment = "elixir/fib",
): Promise<Run> {
  const name = basename(assignment);
  const mount = `${join(examples, assignment)}:/work/${name}:ro`;
  const args = ["run", "--rm", "--network", "none", "-v", mount, ...options];
  return docker([...args, image ?? "", name, submissions, "-j", "2"]);
}

/** Whether the Docker engine is at least this major version. */
async function dockerAtLeast(major: number): Promise<boolean> {
  if (image === undefined) return false;
  const { stdout } = await docker(["version", "--format", "{{.Server.Version}}"]);
  return Number.parseInt(stdout, 10) >= major;
}

async function docker(args: string[]): Promise<Run> {
  try {
    const { stdout, stderr } = await promisify(execFile)("docker", args, {
      maxBuffer: 64 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code?: number; stdout: string; stderr: string };
    return { code: code ?? -1, stdout, stderr };
  }
}

// `--security-opt writable-cgroups` is new in Docker 28; older versions refuse it.
const writableCgroups = await dockerAtLeast(28);

void describe("container image", { skip: image === undefined && "set DP_WASM_IMAGE" }, () => {
  void it("refuses to grade without cgroup confinement", async () => {
    const run = await grade([], "fib/submissions/good.exs");
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /cgroup confinement is not available/);
  });

  void it("grades without cgroups and without privileges when allowed", async () => {
    const unprivileged = ["--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID"];
    const run = await grade(
      [...unprivileged, "-e", "DP_WASM_CONFINE=auto"],
      "fib/submissions/good.exs",
    );
    assert.equal(run.code, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /dp-wasm-init/);
    assert.match(
      run.stderr,
      new RegExp(`^sandbox: no cgroup confinement \\(.*\\)${USERS}${LANDLOCK}`, "m"),
    );
    const [result] = z.array(JobResult).parse(JSON.parse(run.stdout));
    assert.equal(result?.score, 14);
  });

  void it(
    "grades confined in writable cgroups without privileges",
    { skip: !writableCgroups && "writable-cgroups needs Docker 28" },
    async () => {
      const run = await grade(WRITABLE_CGROUPS, "fib/submissions/good.exs");
      assert.equal(run.code, 0, run.stderr);
      assert.doesNotMatch(run.stderr, /dp-wasm-init/);
      assert.match(
        run.stderr,
        new RegExp(`^sandbox: cgroup confinement in /sys/fs/cgroup/ .*${USERS}${LANDLOCK}`, "m"),
      );
      const [result] = z.array(JobResult).parse(JSON.parse(run.stdout));
      assert.equal(result?.score, 14);
    },
  );

  void it("grades confined, as separate unprivileged users", async () => {
    const run = await grade(CONFINED, "fib/submissions");
    assert.equal(run.code, 0, run.stderr);
    assert.match(
      run.stderr,
      new RegExp(
        `^sandbox: cgroup confinement in /sys/fs/cgroup/ \\(2 CPUs per submission\\)${USERS}${LANDLOCK}`,
        "m",
      ),
    );

    const results = new Map(
      z
        .array(JobResult)
        .parse(JSON.parse(run.stdout))
        .map((result) => [result.submission, result]),
    );
    // Identified by their paths as found in the directory given.
    const result = (name: string) => {
      const found = results.get(`fib/submissions/${name}`);
      assert.ok(found, `no result for ${name}`);
      return found;
    };
    assert.deepEqual([result("good.exs").score, result("good.exs").maxScore], [14, 14]);
    assert.equal(result("broken.exs").status, "compile_error");
    assert.equal(result("evil.exs").score, 0);
    for (const { submission, status, error } of results.values()) {
      assert.notEqual(status, "infrastructure_error", `${submission}: ${error ?? ""}`);
    }
  });

  for (const [assignment, runtimeFile] of [
    ["elixir/fib", "popcorn/LICENSE"],
    ["prolog/fib", "swipl/swipl-web.wasm"],
  ] as const) {
    void it(`bundles ${assignment}'s public graders for the sandbox files`, async (t) => {
      const name = `dp-wasm-bundle-${String(process.pid)}`;
      const out = await mkdtemp(join(tmpdir(), "dp-wasm-image-bundle-"));
      try {
        // Kept after it exits, to copy what it wrote out of it.
        const run = await docker([
          ...["run", "--name", name, "--network", "none"],
          ...["-v", `${join(examples, assignment)}:/work/fib:ro`, ...CONFINED, image ?? ""],
          ...["fib", "--bundle", "package"],
        ]);
        assert.equal(run.code, 0, run.stderr);
        assert.match(run.stderr, /wrote package: public$/m);
        const copied = await docker(["cp", `${name}:/work/package`, join(out, "package")]);
        assert.equal(copied.code, 0, copied.stderr);
        const readManifest = async (dir: string) =>
          JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as unknown;
        const bundle = GradingPackageManifest.parse(await readManifest(join(out, "package")));
        assert.deepEqual(
          bundle.graders.map((grader) => grader.name),
          ["public"],
        );
        const [grader] = bundle.graders;
        assert.ok(grader);
        await access(join(out, "package", `${grader.artifact.url}.br`));
        if (sandboxDir === undefined) {
          t.diagnostic("not checked against the sandbox files: DP_WASM_SANDBOX is not set");
          return;
        }
        const sandbox = SandboxManifest.parse(await readManifest(sandboxDir));
        // Pinned to the runtime the sandbox files hold.
        assert.deepEqual(
          sandbox.runtimes.find((runtime) => runtime.id === bundle.runtime.id),
          bundle.runtime,
        );
        assert.ok(sandbox.files.some((file) => file.path === runtimeFile));
        assert.ok(sandbox.files.some((file) => file.path.startsWith("popcorn-language/")));
      } finally {
        await docker(["rm", "--force", name]);
        await rm(out, { recursive: true, force: true });
      }
    });
  }

  for (const [assignment, maxScore] of [
    ["prolog/fib", 5],
    ["prolog/schedule", 2],
  ] as const) {
    void it(`grades ${assignment} through confined SWI-Prolog workers`, async () => {
      const run = await grade(
        writableCgroups ? WRITABLE_CGROUPS : CONFINED,
        `${basename(assignment)}/submissions/good.pl`,
        assignment,
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stderr, /sandbox: cgroup confinement/);
      const [result] = z.array(JobResult).parse(JSON.parse(run.stdout));
      assert.equal(result?.verdict.kind, "passed");
      assert.equal(result.score, maxScore);
      assert.equal(result.maxScore, maxScore);
    });
  }

  void it("requires Landlock and supports automatic fallback", async () => {
    const options = ["-e", "DP_WASM_CONFINE=auto", "-e", "DP_WASM_SANDBOX_HELPER="];
    const required = await grade(options, "fib/submissions/good.exs");
    assert.notEqual(required.code, 0);
    assert.match(required.stderr, /Landlock is not available: DP_WASM_SANDBOX_HELPER is unset/);

    const fallback = await grade(
      [...options, "-e", "DP_WASM_LANDLOCK=auto"],
      "fib/submissions/good.exs",
    );
    assert.equal(fallback.code, 0, fallback.stderr);
    assert.match(fallback.stderr, /no Landlock \(DP_WASM_SANDBOX_HELPER is unset\)/);
    assert.match(fallback.stderr, /has the world-readable bit set without Landlock/);
  });

  for (const [how, signal, code] of [
    ["docker stop", "SIGTERM", 143],
    ["Ctrl+C on docker run", "SIGINT", 130],
  ] as const) {
    void it(`stops on ${how}, writing the results so far`, async () => {
      const name = `dp-wasm-stop-${String(process.pid)}-${signal}`;
      const started = await docker([
        "run",
        "--detach",
        "--name",
        name,
        "--network",
        "none",
        "-v",
        `${fibExample}:/work/fib:ro`,
        ...CONFINED,
        image ?? "",
        "fib",
        "fib/submissions",
      ]);
      assert.equal(started.code, 0, started.stderr);
      try {
        // Once the first submission is graded.
        let logs: Run = { code: 0, stdout: "", stderr: "" };
        for (let i = 0; i < 600 && !logs.stderr.includes(" graded "); i++) {
          await delay(100);
          logs = await docker(["logs", name]);
        }
        assert.match(logs.stderr, / graded /);
        const before = performance.now();
        // The coordinator is the container's PID 1, which gets only the
        // signals it handles: unhandled, docker stop would wait 30 s here.
        const stopped =
          signal === "SIGTERM"
            ? await docker(["stop", "--time", "30", name])
            : await docker(["kill", "--signal", signal, name]);
        assert.equal(stopped.code, 0, stopped.stderr);
        const exit = await docker(["wait", name]);
        assert.ok(performance.now() - before < 10_000, "stopped in time");
        assert.equal(exit.stdout.trim(), String(code));
        logs = await docker(["logs", name]);
        assert.match(logs.stderr, new RegExp(`${signal}: stopping the sandbox processes`));
        assert.match(logs.stderr, /stopped: \d of 5 submissions were not graded/);
        const results = z.array(JobResult).parse(JSON.parse(logs.stdout));
        assert.ok(results.length >= 1 && results.length < 5);
      } finally {
        await docker(["rm", "--force", name]);
      }
    });
  }

  void it("denies file reads and writes in the kernel under Docker's default profile", async () => {
    // Run regular Node I/O under the helper and check the same fixtures are
    // accessible to the same user before applying the Landlock policy.
    const app = "/app/packages/cli/dist/main.js";
    const secretFiles = ["/work/fib/hidden.exs", "/work/fib/submissions/good.exs"];
    const script = `
      const { readFileSync, writeFileSync } = require('node:fs');
      const assert = require('node:assert/strict');
      readFileSync(${JSON.stringify(app)});
      const readAndWrite = [
        ...${JSON.stringify(secretFiles)}.map(path => () => readFileSync(path)),
        () => writeFileSync('/scratch/probe', 'test'),
      ];
      if (process.argv[1] === 'unconfined') {
        for (const access of readAndWrite) access();
        assert.equal(readFileSync('/proc/self/oom_score_adj', 'utf8').trim(), '1000');
      } else {
        for (const access of readAndWrite) assert.throws(access, { code: 'EACCES' });
      }
    `;
    const common = [
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "2000000000:2000000000",
      "--tmpfs",
      "/scratch:mode=1777",
      "-v",
      `${fibExample}:/work/fib:ro`,
      "--entrypoint",
      "/usr/local/bin/dp-wasm-init",
      image ?? "",
      "sandbox-exec",
    ];
    const node = ["--", "/nodejs/bin/node", "--eval", script];
    const unconfined = await docker([...common, "--no-landlock", ...node, "unconfined"]);
    assert.equal(unconfined.code, 0, unconfined.stderr);
    const confined = await docker([...common, "--read", "/app/packages", ...node, "confined"]);
    assert.equal(confined.code, 0, confined.stderr);
  });

  void it("confines worker sockets, descriptors, signals, and IPC across Landlock domains", async () => {
    const helper = "/usr/local/bin/dp-wasm-init";
    const worker = String.raw`
      const assert = require('node:assert/strict');
      const { fstatSync, readFileSync, writeSync } = require('node:fs');
      const { createConnection, createServer } = require('node:net');
      const { createSocket } = require('node:dgram');
      const [mode, parent, socketName] = process.argv.slice(1);

      async function check() {
        assert.throws(() => fstatSync(100), { code: 'EBADF' });
        writeSync(3, 'ipc');
        for (const address of ['127.0.0.1', '::1']) {
          await assert.rejects(new Promise((resolve, reject) => {
            const server = createServer();
            server.once('error', reject);
            server.listen(0, address, () => server.close(resolve));
          }), { code: 'EAFNOSUPPORT' });
        }
        await assert.rejects(new Promise((resolve, reject) => {
          const socket = createSocket('udp4');
          socket.once('error', reject);
          socket.bind(0, '127.0.0.1', () => socket.close(resolve));
        }), { code: 'EAFNOSUPPORT' });

        const connect = () => new Promise((resolve, reject) => {
          const socket = createConnection('\0' + socketName);
          socket.once('error', reject);
          socket.once('connect', () => { socket.destroy(); resolve(); });
        });
        // Signals only to itself, also without Landlock's signal scope.
        assert.equal(process.kill(process.pid, 0), true);
        for (const target of [Number(parent), 0, -1]) {
          assert.throws(() => process.kill(target, 0), { code: 'EPERM' });
        }
        if (mode === 'scoped') {
          await assert.rejects(connect, { code: 'EPERM' });
        } else {
          assert.match(readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\s+1$/m);
          await connect();
        }
      }
      check().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const harness = String.raw`
      const assert = require('node:assert/strict');
      const { execFileSync, spawn } = require('node:child_process');
      const { once } = require('node:events');
      const { closeSync, openSync } = require('node:fs');
      const { createServer } = require('node:net');
      const helper = ${JSON.stringify(helper)};
      const socketName = 'dp-wasm-ipc-test';
      const server = createServer(socket => socket.destroy());

      async function check(landlockArgs, mode) {
        const fd = openSync('/dev/null', 'r');
        const child = spawn(helper, [
          'sandbox-exec', ...landlockArgs, '--', process.execPath, '--eval',
          ${JSON.stringify(worker)}, mode, String(process.pid), socketName,
        ], { stdio: ['ignore', 'inherit', 'inherit', 'pipe', ...Array(96).fill('ignore'), fd], timeout: 10000 });
        closeSync(fd);
        let ipc = '';
        child.stdio[3].setEncoding('utf8').on('data', chunk => { ipc += chunk; });
        const [code] = await once(child, 'close');
        assert.equal(code, 0);
        assert.equal(ipc, 'ipc');
      }

      async function main() {
        const abi = Number(execFileSync(helper, ['landlock-probe'], { encoding: 'utf8' }));
        const loopback = createServer();
        await once(loopback.listen(0, '127.0.0.1'), 'listening');
        loopback.close();
        await once(server.listen('\0' + socketName), 'listening');
        try {
          await check(['--no-landlock'], 'plain');
          if (abi >= 6) await check([], 'scoped');
        } finally {
          server.close();
        }
      }
      main().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const run = await docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "2000000000:2000000000",
      "--entrypoint",
      "/nodejs/bin/node",
      image ?? "",
      "--eval",
      harness,
    ]);
    assert.equal(run.code, 0, run.stderr);
  });
});
