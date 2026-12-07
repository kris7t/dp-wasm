import type { GraderHost, PlannedTest } from "@dp-wasm/protocol";

export type VmRole = "student" | "grader";

export interface VmOptions {
  role: VmRole;
  /** Maximum Wasm linear memory. */
  memoryBytes: number;
  /** Combined stdout and stderr the VM may write before it is killed. */
  outputBytes: number;
  /**
   * Largest call payload or reply the VM may pass on. The host process
   * refuses larger ones itself, so its messages to the coordinator stay
   * bounded.
   */
  payloadBytes: number;
  /** Largest artifact the VM may compile; refused by the host process too. */
  artifactBytes: number;
}

/**
 * Why a VM stopped. `disposed` is the normal end of a VM's life. `host_lost`
 * means the process running it died or was killed, which may have nothing to
 * do with this VM: other VMs share the process.
 */
export type VmExitReason = "disposed" | "crashed" | "output_limit" | "timeout" | "host_lost";

export type VmOutputChunk = [stream: "stdout" | "stderr", text: string];

export interface VmExit {
  reason: VmExitReason;
  detail?: string | undefined;
  /** A bounded prefix of the VM's output, in the order the runtime delivered it. */
  output?: VmOutputChunk[] | undefined;
  /** Cumulative student VM request time, including any interrupted call. */
  studentVmMs?: number | undefined;
}

/** Failures of a VM operation. Measured and enforced by the host. */
export interface VmFailure {
  kind: "crashed" | "output_limit" | "protocol_error" | "timeout" | "host_lost";
  detail?: string | undefined;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; failure: VmFailure };
export type VmCallOutcome = Outcome<Uint8Array> & { studentVmMs?: number | undefined };

/**
 * A compiled submission. Untrusted; only ever loaded into student VMs.
 *
 * A runtime adapter's VMs produce and load its bytes (a `Uint8Array`), which
 * any VM of the runtime can load. A remote provider keeps them where they
 * were compiled and hands out a reference instead, which only its own VMs
 * load; unless it exports them, as it must where that process doesn't
 * outlive the VM that compiled them (see {@link ProcessScope}).
 */
export interface Artifact {
  readonly byteLength: number;
}

export type CompileOutcome =
  { ok: true; artifact: Artifact; diagnostics: string[] } | { ok: false; diagnostics: string[] };

/** How a grader ran a test; `error` if it failed. */
export type GraderRun = { ok: true } | { ok: false; error: string };

/**
 * What a VM's last test left, once {@link Vm.recycle} ended it: the output
 * it wrote and, in a student VM, its student VM time. `reusable` unless the
 * VM couldn't undo what the test left behind.
 */
export interface Recycled {
  reusable: boolean;
  output?: VmOutputChunk[] | undefined;
  studentVmMs?: number | undefined;
}

export interface SourceFile {
  /** Name used in diagnostics, e.g. a path relative to the assignment. */
  fileName: string;
  source: string;
}

/** A grader script and the support files it includes. */
export interface GraderCode extends SourceFile {
  /** Compiled in order, before the script. */
  include: SourceFile[];
  /**
   * Compiled first, and available only while the grader compiles (e.g. a
   * reference solution for precomputing expected answers): not part of the
   * compiled grader, which must not call them.
   */
  compileOnly?: SourceFile[] | undefined;
}

/**
 * A compiled grader (e.g. `.beam` binaries of its included files and its
 * script), or why it doesn't compile. Trusted, unlike a submission's
 * artifact: it is built from the assignment's code alone, so it may be
 * loaded into any grader VM.
 */
export type GraderBuild =
  { ok: true; artifact: Uint8Array; tests: PlannedTest[] } | { ok: false; error: string };

/**
 * A test a grader defines, known once the grader is compiled: a job runs
 * each, in a grader VM of its own or that of the grader's previous test (see
 * `Isolation`), and records each, also if it couldn't run.
 */
export type { PlannedTest };

/**
 * One running instance of a runtime. Lease one, use it for one compile, or
 * for a test case and, after {@link recycle}, for the next ones, then dispose
 * of it. A student VM runs one test for each {@link load}; a grader VM, one
 * for each {@link runGrader}, of the same grader.
 *
 * The caller enforces compile, load, and grader deadlines. The adapter enforces
 * the test's execution budget at its student runtime boundary.
 */
export interface Vm {
  readonly runtime: string;
  /**
   * Resolves when the VM stops for any reason, including {@link dispose},
   * once it is torn down: nothing it ran can still run. A VM with a host
   * process of its own is torn down with that process. Rejects with a
   * {@link TeardownError} if that can't be confirmed. Providers bound how
   * long this takes after {@link dispose}.
   */
  readonly exited: Promise<VmExit>;

  compile(source: string, fileName: string, timeoutMs: number): Promise<Outcome<CompileOutcome>>;
  /** Loads an artifact compiled by a VM from the same provider. */
  load(
    artifact: Artifact,
    timeoutMs: number,
    executionBudgetMs: number,
  ): Promise<Outcome<undefined>>;
  /** Run one request in the loaded VM. The caller serializes requests per VM. */
  call(payload: Uint8Array): Promise<VmCallOutcome>;
  /** Compiles a grader: its compile-only files, its included files, then its script. */
  compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>>;
  /**
   * Loads a compiled grader (unless the VM already has it) and runs its test
   * number `test` (in the order of its plan). Requests the grader sends are
   * passed to `host`; requests from VMs not running a grader are ignored.
   */
  runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
  ): Promise<Outcome<GraderRun>>;
  /**
   * Ends the VM's test, so that it can run another, and reports what the
   * test left ({@link Recycled}); the output limit then starts over. With
   * `reset`, the VM first undoes what the test left behind: a student VM
   * returns to the state it had before it loaded the artifact (load it again
   * for the next test), a grader VM to that before the grader's first test.
   * A VM that can't reports not being `reusable`: dispose of it. Without
   * `reset`, the next test finds the VM as this one left it; a student VM
   * loading the same artifact again only starts the next test.
   */
  recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>>;
  /** Kills the VM immediately. Idempotent. */
  dispose(): void;
}

/** Boots VMs of one language runtime in the current realm. */
export interface RuntimeAdapter {
  readonly id: string;
  boot(options: VmOptions): Promise<Vm>;
}

/**
 * The VMs a host process runs: `job`, all the VMs of one role of a job, one
 * after another; `vm`, a single VM, so that nothing that ran in one VM's
 * process is left for the next one. A process for a single VM exports the
 * artifacts it compiles (see {@link Artifact}).
 */
export type ProcessScope = "job" | "vm";

/** Source of fresh VMs; may run them locally or in other processes. */
export interface VmProvider {
  /**
   * Boots or hands out a VM. Settles either with a VM the caller then owns
   * (and disposes of), or with nothing of the lease left: rejects with
   * {@link HostLostError} if the process that would run it is lost (or, for
   * providers that bound it, takes too long to hand out the VM), and with
   * `signal`'s reason once it is aborted, after any VM the lease started
   * meanwhile is disposed of and torn down (see {@link leaseUnlessAborted}).
   */
  lease(runtime: string, options: VmOptions, signal?: AbortSignal): Promise<Vm>;
  /**
   * A provider for the VMs of one job, run by processes that no other job
   * uses, so that what happens there can only affect that job. Close it after
   * the job: closing resolves once what its VMs held is released, and rejects
   * if that can't be confirmed, which fails the job; closing again does the
   * same. `scopes` says, per role, whether the job's VMs share a host
   * process (`job`, the default) or each have one of their own (`vm`); a VM
   * of the latter is leased only once the previous VM of its role and its
   * process are gone, so lease them one at a time. Without this method, jobs
   * lease from this provider directly, and can't have processes per VM.
   */
  forJob?(scopes?: Partial<Record<VmRole, ProcessScope>>): VmProvider;
  close(): Promise<void>;
}

/**
 * Host processes that were lost, by the role of the VMs they run (or would
 * run), and why: the job's sandbox host process (`student`), its grader
 * host process, or both.
 */
export type HostLosses = Partial<Record<VmRole, string>>;

/** The detail of a host process lost without a reason given. */
export const HOST_EXITED = "exited";

/** The process that runs (or would run) a VM was lost. */
export class HostLostError extends Error {
  override name = "HostLostError";
  readonly losses: HostLosses;

  constructor(losses: HostLosses) {
    super(describeLosses(losses));
    this.losses = losses;
  }
}

/**
 * A VM's teardown couldn't be confirmed: what it ran may still run. Its job
 * can't go on, and isn't graded again, which the job could only do next to
 * what may remain.
 */
export class TeardownError extends Error {
  override name = "TeardownError";
}

/** E.g. "the sandbox host process (out of memory)". */
export function describeLosses(losses: HostLosses): string {
  return Object.entries(losses)
    .map(([role, detail]) => `the ${hostName(role as VmRole)} host process (${detail})`)
    .join(" and ");
}

/** What a host process running VMs of `role` is called. */
export function hostName(role: VmRole): string {
  return role === "student" ? "sandbox" : "grader";
}

/**
 * The VM `leasing` gives, unless `signal` aborts first: then, once that VM,
 * if any, is disposed of and torn down, so that nothing of an abandoned
 * lease remains (see {@link VmProvider.lease}), rejects with how the lease
 * ended badly, if it did (its host was lost, or the VM's teardown failed),
 * for whoever owns the job's VMs to judge, or else with `signal`'s reason.
 */
export async function leaseUnlessAborted(
  leasing: Promise<Vm>,
  signal: AbortSignal | undefined,
  role: VmRole,
): Promise<Vm> {
  if (signal === undefined) return leasing;
  const { promise: aborted, resolve: abort } = Promise.withResolvers<typeof ABORTED>();
  const onAbort = () => {
    abort(ABORTED);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    const first = await Promise.race([leasing, aborted]);
    if (first !== ABORTED && !signal.aborted) return first;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  const late = await leasing.catch((error: unknown) => {
    if (error instanceof TeardownError || error instanceof HostLostError) throw error;
    return undefined;
  });
  if (late !== undefined) {
    late.dispose();
    const exit = await late.exited;
    if (exit.reason === "host_lost")
      throw new HostLostError({ [role]: exit.detail ?? HOST_EXITED });
  }
  throw signal.reason as Error;
}

/**
 * Of two ways something failed (either may be `undefined`), the one that
 * matters more: a failed teardown ({@link TeardownError}: what ran may still
 * run), then any other failure, then a lost host ({@link HostLostError},
 * which only has the job graded again). Of two alike, the first.
 */
export function worseFailure(
  first: Error | undefined,
  second: Error | undefined,
): Error | undefined {
  return severity(second) > severity(first) ? second : first;
}

/**
 * What a rejection means as a failure: an `Error` as it is; anything else,
 * even `undefined`, as an `Error` all the same: whatever rejected failed.
 */
export function failureOf(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error("failed without a reason", { cause: reason });
}

function severity(failure: Error | undefined): number {
  if (failure === undefined) return 0;
  if (failure instanceof HostLostError) return 1;
  if (failure instanceof TeardownError) return 3;
  return 2;
}

const ABORTED: unique symbol = Symbol("aborted");
