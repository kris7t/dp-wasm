#!/usr/bin/env -S node --disable-sigusr1 --disallow-code-generation-from-strings
/**
 * dp-grade: grades a batch of submissions for one assignment.
 *
 *   dp-grade <assignment-dir> <submission-file-or-dir>... [options]
 */
import { stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";

import { compileGraders, maxMessageBytes, runJob } from "@dp-wasm/core";
import {
  type Confinement,
  type Assignment,
  jobSpec,
  loadAssignment,
  ProcessPool,
  parseConfineMode,
  parseSandboxUser,
} from "@dp-wasm/node";
import { type Isolation, IsolationMode, type JobResult } from "@dp-wasm/protocol";

import { gradeBatch } from "./batch.ts";
import { ReportFile } from "./report-file.ts";
import { details, needsReview, summary } from "./report.ts";
import { readSubmission, submissionFiles } from "./submissions.ts";
import { forTerminal, jsonForTerminal, linesForTerminal } from "./terminal.ts";

const USAGE = `Usage: dp-grade <assignment-dir> <submission-file-or-dir>... [options]

Submissions are files, or the files with the submission's extension in
directories; each is identified in the results by its path as given.

Options:
  -o, --out <file>        Write results as JSON to <file>, readable only by
                          the user running dp-grade (default: stdout)
  -j, --concurrency <n>   Submissions graded in parallel (default: 1). Each
                          uses up to --job-cpus CPUs: keep their product
                          below the CPUs available, or jobs slow down each
                          other's student code
      --job-cpus <n>      CPUs one submission's sandbox processes may use
                          together, when confined in cgroups (default: 2;
                          1 boots VMs about half as fast, but lets more
                          submissions run side by side)
  -g, --grader <name>     Run this grader; repeat or separate names with commas.
                          Only the tests of the selected graders are scored.
                          Default: all graders of the assignment, in order
      --student-isolation <mode>
      --grader-isolation <mode>
                          How tests are kept apart in student and grader VMs:
                          process (a VM in a sandbox process of its own for
                          each test, and for compiling; about 0.4 s more per
                          test), vm (a VM of its own for each test), reset
                          (the VM of the previous test, after undoing what
                          that test left behind; vm where the runtime
                          can't), none (that VM as it is). A VM that failed
                          is never reused. Default: the assignment's
                          isolation, or vm for students and reset for
                          graders
      --glob              Treat submission arguments as glob patterns (quote
                          them), e.g. 'submissions/*/fib.ex', expanded by
                          dp-grade rather than the shell: no limit on the
                          length of the command line
      --confine <mode>    Confine sandbox processes in cgroups: auto (when a
                          delegated cgroup v2 subtree is available), cgroup
                          (required), none. Default: $DP_WASM_CONFINE, or auto
      --sandbox-user <u>  Users for sandbox processes: auto (when running as
                          root: a user of its own for each process, from uids
                          2000000000-2000999999), required (the same; fail
                          unless possible), none, <first>-<last> (a range of
                          uids, each process its own), or
                          <uid>[:<gid>],<uid>[:<gid>] (fixed, for students and
                          graders). Default: $DP_WASM_SANDBOX_USER, or auto
      --debug             Show sandbox host processes' stderr
  -h, --help              Show this help

SIGINT (Ctrl+C) or SIGTERM stops grading: the sandbox processes are stopped,
the results of the submissions graded so far are written, and the exit code
is 130 or 143. The submissions being graded are left out. A second signal
stops at once, without writing results.

Grading also stops, likewise, if a sandbox process may have outlived its
teardown, so that nothing is graded next to it: the exit code is then 1.
`;

/** The signals that stop grading, and the exit codes they lead to (128 + signal number). */
const STOP_SIGNALS = { SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Aborted, with the exit code as its reason, by the first stop signal. Handled
 * here, not left to Node: in the container the coordinator is PID 1, which
 * ignores signals it doesn't handle, so `docker stop` would wait and kill it.
 */
const stop = new AbortController();
for (const [name, code] of Object.entries(STOP_SIGNALS)) {
  process.on(name, () => {
    if (stop.signal.aborted) {
      log(`${name} again: stopping at once`);
      process.exit(code);
    }
    log(`${name}: stopping the sandbox processes (${name} again stops at once)`);
    stop.abort(code);
  });
}
const stopped = (): boolean => stop.signal.aborted;

/** A message of dp-grade's own on stderr, which may quote untrusted text. */
function log(message: string): void {
  process.stderr.write(`dp-grade: ${linesForTerminal(message)}\n`);
}
const stopCode = (): number => stop.signal.reason as number;
/** Whether a sandbox process may have outlived its teardown, which stops grading. */
let poolFailed = false;
// Not narrowed by TypeScript across the call to `main`, unlike reading `poolFailed`.
const failed = (): boolean => poolFailed;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o" },
      concurrency: { type: "string", short: "j", default: "1" },
      "job-cpus": { type: "string", default: "2" },
      grader: { type: "string", short: "g", multiple: true },
      "student-isolation": { type: "string" },
      "grader-isolation": { type: "string" },
      glob: { type: "boolean", default: false },
      confine: { type: "string" },
      "sandbox-user": { type: "string" },
      debug: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [assignmentDir, ...inputs] = positionals;
  if (values.help || assignmentDir === undefined || inputs.length === 0) {
    process.stderr.write(USAGE);
    return values.help ? 0 : 2;
  }
  const concurrency = Number(values.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    log("--concurrency must be a positive integer");
    return 2;
  }
  const jobCpus = Number(values["job-cpus"]);
  if (!(jobCpus > 0 && Number.isFinite(jobCpus))) {
    log("--job-cpus must be a positive number");
    return 2;
  }

  const studentIsolation = parseIsolation(values["student-isolation"]);
  const graderIsolation = parseIsolation(values["grader-isolation"]);
  if (studentIsolation === null || graderIsolation === null) {
    log("--student-isolation and --grader-isolation must be process, vm, reset or none");
    return 2;
  }

  // Before grading, so that an unwritable destination fails at once.
  await using report = values.out === undefined ? undefined : await ReportFile.create(values.out);

  const selected = values.grader?.flatMap((g) => g.split(",")).map((g) => g.trim());
  const assignment = await loadAssignment(
    assignmentDir,
    selected === undefined ? {} : { graders: selected },
  );
  const extension = extname(assignment.manifest.submission.fileName);
  let files: string[];
  try {
    files = await submissionFiles({ inputs, extension, glob: values.glob });
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (files.length === 0) {
    log(`no ${extension} submissions found`);
    return 2;
  }

  const confine = values.confine === undefined ? undefined : parseConfineMode(values.confine);
  if (values.confine !== undefined && confine === undefined) {
    log("--confine must be auto, cgroup or none");
    return 2;
  }
  const sandboxUser = values["sandbox-user"];
  const user = sandboxUser === undefined ? undefined : parseSandboxUser(sandboxUser);
  if (sandboxUser !== undefined && user === undefined) {
    log(
      "--sandbox-user must be auto, required, none, <first>-<last>, or two different <uid>[:<gid>]",
    );
    return 2;
  }

  // Each job gets a student and a grader process of its own, sharing its CPUs.
  const { limits, runtime } = assignment.manifest;
  const isolation: Isolation = {
    student: studentIsolation ?? assignment.manifest.isolation.student,
    grader: graderIsolation ?? assignment.manifest.isolation.grader,
  };
  const pool = new ProcessPool({
    jobs: concurrency,
    jobCpus,
    inheritStderr: values.debug,
    ...(confine === undefined ? {} : { confine }),
    ...(user === undefined ? {} : { user }),
    vmMemoryBytes: { student: limits.memoryBytes, grader: limits.graderMemoryBytes },
    maxMessageBytes: maxMessageBytes(limits),
    log,
  });
  // Stopping closes the pool, which kills its processes; what is running fails.
  const closeOnStop = () => void pool.close();
  if (stopped()) closeOnStop();
  else stop.signal.addEventListener("abort", closeOnStop, { once: true });
  const confinement = await pool.confinement().catch(async (error: unknown) => {
    await pool.close();
    throw error;
  });
  if (stopped()) {
    await pool.close();
    return stopCode();
  }
  process.stderr.write(`${linesForTerminal(describe(confinement))}\n`);
  if ("unavailable" in confinement.landlock && confinement.landlock.unavailable !== "disabled") {
    await warnAboutInputPermissions(confinement, assignment, files);
  }

  // Once for all submissions; a grader that doesn't compile stops here.
  let graders: Awaited<ReturnType<typeof compileGraders>>;
  try {
    graders = await compileGraders(pool, runtime, assignment.graders, limits);
  } catch (error) {
    await pool.close();
    if (stopped()) return stopCode();
    throw error;
  }
  if (stopped()) {
    await pool.close();
    return stopCode();
  }

  const plannedTests = graders.reduce((sum, g) => sum + g.plan.tests.length, 0);
  // Summary lines align on the longest path.
  const width = Math.max(...files.map((file) => forTerminal(file).length));
  let results: JobResult[];
  try {
    results = await gradeBatch({
      files,
      concurrency,
      graders,
      read: (file) => readSubmission(file, assignment.manifest.submission.maxBytes),
      // Identified by its path as given: names alone may repeat across directories.
      grade: (file, source) =>
        runJob(pool, { ...jobSpec(assignment, file, source), graders, isolation }),
      // A pool that failed runs nothing more (see `ProcessPool.failed`).
      signal: AbortSignal.any([stop.signal, pool.failed]),
      onResult: (result) => {
        process.stderr.write(`${summary(result, { width, plannedTests })}\n`);
        // A single submission is being worked on: show what it lost points for.
        if (files.length === 1) {
          for (const line of details(result)) process.stderr.write(`${line}\n`);
        }
      },
    });
  } finally {
    await pool.close();
  }

  const json = `${jsonForTerminal(results)}\n`;
  if (report === undefined) process.stdout.write(json);
  else await report.commit(json);
  const left = `${String(files.length - results.length)} of ${String(files.length)}`;
  if (stopped()) {
    log(`stopped: ${left} submissions were not graded and are left out of the results`);
    return stopCode();
  }
  if (pool.failed.aborted) {
    const { message } = pool.failed.reason as Error;
    log(`stopped, as ${message}: ${left} submissions were not graded and are left out`);
    poolFailed = true;
    return 1;
  }
  // The report is complete either way; 1 asks to review the grading itself.
  return results.some(needsReview) ? 1 : 0;
}

/** `undefined` if not given, `null` if invalid. */
function parseIsolation(value: string | undefined): IsolationMode | undefined | null {
  if (value === undefined) return undefined;
  const mode = IsolationMode.safeParse(value);
  return mode.success ? mode.data : null;
}

function describe(confinement: Confinement): string {
  const cgroup =
    "root" in confinement.cgroup
      ? `cgroup confinement in ${confinement.cgroup.root} (${
          confinement.cgroup.jobCpus === null
            ? "no CPU limit: the cpu controller is not delegated"
            : `${String(confinement.cgroup.jobCpus)} CPU${confinement.cgroup.jobCpus === 1 ? "" : "s"} per submission`
        })`
      : `no cgroup confinement (${confinement.cgroup.unavailable})`;
  const { users } = confinement;
  const id = ({ uid, gid }: { uid: number; gid: number }) => `${String(uid)}:${String(gid)}`;
  let user = "";
  if (users?.kind === "role") {
    user = `, students as ${id(users.users.student)}, graders as ${id(users.users.grader)}`;
  } else if (users?.kind === "range") {
    const { first, last } = users.range;
    user = `, each sandbox process as a user of its own (uids ${String(first)}-${String(last)})`;
  }
  const landlock =
    "abi" in confinement.landlock
      ? `Landlock ABI ${String(confinement.landlock.abi)}`
      : `no Landlock (${confinement.landlock.unavailable})`;
  return `sandbox: ${cgroup}${user}, ${landlock}`;
}

async function warnAboutInputPermissions(
  confinement: Confinement,
  assignment: Assignment,
  submissions: string[],
): Promise<void> {
  if (confinement.users === null) {
    log("sandbox processes share the coordinator's filesystem user");
    return;
  }
  const sources = assignment.manifest.graders.flatMap((grader) => [
    grader.file,
    ...grader.include,
    ...grader.compileOnly,
  ]);
  for (const path of [
    ...["assignment.json", ...sources].map((file) => join(assignment.dir, file)),
    ...submissions,
  ]) {
    const info = await stat(path).catch(() => undefined);
    if (info !== undefined && (info.mode & 0o004) !== 0) {
      log(`${path} has the world-readable bit set without Landlock`);
      return;
    }
  }
}

process.exitCode = await main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  return 1;
});
// Stopped: jobs that were cut off wind down by themselves, but needn't be
// waited for; nor need a process that outlived its teardown.
if (stopped() || failed()) {
  setTimeout(() => process.exit(), 2_000).unref();
}
