import type { GraderHost } from "@dp-wasm/protocol";

export type VmRole = "student" | "grader";

export interface VmOptions {
  role: VmRole;
  /** Maximum Wasm linear memory. */
  memoryBytes: number;
  /** Output the VM may write outside of calls before it is killed. */
  outputBytes: number;
}

/** Why a VM stopped. `disposed` is the normal end of a VM's life. */
export type VmExitReason = "disposed" | "crashed" | "output_limit";

export interface VmExit {
  reason: VmExitReason;
  detail?: string | undefined;
}

/** Failures of a VM operation. Timeouts are enforced by the caller, not the VM. */
export interface VmFailure {
  kind: "crashed" | "output_limit" | "protocol_error";
  detail?: string | undefined;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; failure: VmFailure };

export type CompileOutcome =
  | {
      ok: true;
      /** Untrusted; only ever loaded into student VMs. */
      artifact: Uint8Array;
      /** Codec-encoded description of the submission (e.g. its modules) for graders. */
      info: Uint8Array;
      diagnostics: string[];
    }
  | { ok: false; diagnostics: string[] };

export interface CallValue {
  payload: Uint8Array;
  /** Output captured during the call (untrusted, like the payload). */
  output: string;
}

export type GraderRun = { ok: true } | { ok: false; error: string };

export interface SourceFile {
  /** Name used in diagnostics, e.g. a path relative to the assignment. */
  fileName: string;
  source: string;
}

/** A grader script and the support files it includes. */
export interface GraderCode extends SourceFile {
  /** Compiled in order, before the script is evaluated. */
  include: SourceFile[];
}

/**
 * One running instance of a runtime. VMs are single-use: lease one, use it for
 * one compile, one test case or one grader run, then dispose of it.
 *
 * Methods never time out on their own (`timeoutMs` only sizes internal bridge
 * timeouts); callers race them against their deadlines and dispose of the VM.
 */
export interface Vm {
  readonly runtime: string;
  /** Resolves when the VM stops for any reason, including {@link dispose}. */
  readonly exited: Promise<VmExit>;

  compile(source: string, fileName: string, timeoutMs: number): Promise<Outcome<CompileOutcome>>;
  load(artifact: Uint8Array, timeoutMs: number): Promise<Outcome<undefined>>;
  call(payload: Uint8Array, timeoutMs: number): Promise<Outcome<CallValue>>;
  /**
   * Compiles the grader's included files, then evaluates its script. Requests
   * the script sends are passed to `host`; requests from VMs not running a
   * grader are ignored.
   */
  runGrader(
    code: GraderCode,
    info: Uint8Array | null,
    host: GraderHost,
    timeoutMs: number,
  ): Promise<Outcome<GraderRun>>;
  /** Returns and clears the output written outside of calls (truncated). */
  takeOutput(): Promise<string>;
  /** Kills the VM immediately. Idempotent. */
  dispose(): void;
}

/** Boots VMs of one language runtime in the current realm. */
export interface RuntimeAdapter {
  readonly id: string;
  boot(options: VmOptions): Promise<Vm>;
}

/** Source of fresh VMs; may run them locally or in other processes. */
export interface VmProvider {
  lease(runtime: string, options: VmOptions): Promise<Vm>;
  close(): Promise<void>;
}
