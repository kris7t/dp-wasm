/**
 * A scriptable runtime for testing the job runner without Wasm.
 *
 * - `compile`: a source containing "SYNTAX ERROR" fails; the artifact is the source.
 * - `call`: the payload is a command: `echo:<text>`, `big:<bytes>` (a reply of that size), `delay:<ms>`, `hang`, `crash`, `print:<text>`, `put:<text>` (kept in the VM until it is reset), `get` (what was put).
 * - `compileGrader`: the grader source names the tests registered in
 *   `graders`, which make its plan; the artifact holds the source and the
 *   included files' names. A source containing "GRADER ERROR", or not
 *   registered, doesn't compile. `graderBuilds` counts these.
 * - `runGrader`: runs one test of the grader (which does its own
 *   `beginTest` and `endTest`); the included files' names are recorded in
 *   `includes`. The VM stops after the test if it says so (`stop`).
 * - `recycle`: a reset forgets what was put and loaded, and fails (the VM
 *   isn't reusable) if the runtime can't reset (`canReset`), or if the
 *   grader's test says so (`reset`).
 */
import type { CompileDiagnostic } from "@dp-wasm/model";
import type { Required } from "@dp-wasm/model";
import {
  type Artifact,
  type Clock,
  ExecutionBudget,
  EXPIRED,
  type GraderBuild,
  type GraderCode,
  type GraderHost,
  type GraderRun,
  type Outcome,
  type Recycled,
  type RuntimeAdapter,
  systemClock,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmOptions,
  type VmOutputChunk,
  type VmOwner,
} from "@dp-wasm/core";

/** A test of a fake grader: its plan entry, and what its grader VM does. */
export interface FakeTest {
  name: string;
  maxScore?: number;
  required?: Required;
  timeoutMs?: number;
  graderTimeoutMs?: number;
  /** Whether the VM can reset after the test (default true). */
  reset?: boolean;
  /** Stops the VM after the test, as if its output had exceeded the limit just then. */
  stop?: boolean;
  run: (host: GraderHost, index: number) => Promise<void>;
}

export type GraderScript = FakeTest[];

const text = new TextDecoder();
export const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
export const str = (value: Uint8Array): string => text.decode(value);

export class FakeRuntime implements RuntimeAdapter {
  readonly id = "fake";
  readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.clock.after(ms, resolve);
    });
  }

  boots = 0;
  readonly vms: FakeVm[] = [];
  readonly graders = new Map<string, GraderScript>();
  readonly includes: string[][] = [];
  /** Emit each included source as a separate binary to exercise split graders. */
  splitIncludes = false;
  graderBuilds = 0;
  /** Whether VMs can reset (see `recycle`). */
  canReset = true;
  /** Time spent recycling before the VM can report whether it is reusable. */
  recycleMs = 0;
  /** Override cumulative times on the wire without changing the execution budget. */
  reportedTimes: Partial<Record<"call" | "recycle" | "exit", number>> = {};
  /** How long a stopped VM of each role takes to be torn down, i.e. to report its exit. */
  readonly teardownMs = { student: 0, grader: 0 };
  /** How long a VM of each role takes to boot. */
  readonly bootMs = { student: 0, grader: 0 };
  /** Which VMs' teardowns fail (they end `unconfirmed`), by role and boot order within it. */
  failTeardown: ((role: VmOptions["role"], index: number) => boolean) | undefined;
  /** VMs started booting while another of their role was booting or not torn down yet. */
  overlapping = 0;
  readonly #booting = { student: 0, grader: 0 };

  /** VMs still booting. */
  get booting(): number {
    return this.#booting.student + this.#booting.grader;
  }

  async boot(options: VmOptions, owner: VmOwner): Promise<Vm> {
    this.boots++;
    const { role } = options;
    if (this.vms.some((vm) => vm.options.role === role && !vm.torndown)) this.overlapping++;
    // It exists, and is the owner's, before it boots.
    const vm = new FakeVm(this, options);
    this.vms.push(vm);
    let adopted: Vm;
    try {
      adopted = owner.adopt(vm);
    } catch (error) {
      vm.dispose();
      throw error;
    }
    this.#booting[role]++;
    try {
      // Its boot stops with it, as a worker's does.
      if (this.bootMs[role] > 0) await Promise.race([this.delay(this.bootMs[role]), vm.exited]);
    } finally {
      this.#booting[role]--;
    }
    if (!vm.alive) throw new Error("the VM stopped while it booted");
    return adopted;
  }
}

export class FakeVm implements Vm {
  readonly runtime = "fake";
  readonly exited: Promise<VmExit>;
  readonly options: VmOptions;
  loaded: string | undefined;
  /** Whether the VM has stopped and reported its exit. */
  torndown = false;
  /** Loads, tests ended by `recycle`, and resets. */
  loads = 0;
  recycles = 0;
  resets = 0;
  #memory = "";
  #lastTestResets = true;
  #exit: ((exit: VmExit) => void) | undefined;
  #exitValue: VmExit | undefined;
  #executionBudget: ExecutionBudget | undefined;
  readonly #output: VmOutputChunk[] = [];
  readonly #runtime: FakeRuntime;

  constructor(runtime: FakeRuntime, options: VmOptions) {
    this.#runtime = runtime;
    this.options = options;
    const index = runtime.vms.filter((vm) => vm.options.role === options.role).length;
    const fails = runtime.failTeardown?.(options.role, index) ?? false;
    this.exited = new Promise((resolve) => {
      this.#exit = fails
        ? (exit) => {
            resolve({ ...exit, reason: "unconfirmed", detail: "what the VM ran may remain" });
          }
        : resolve;
    });
  }

  get alive(): boolean {
    return this.#exitValue === undefined;
  }

  #stop(exit: VmExit): void {
    if (this.#exitValue !== undefined) return;
    this.#exitValue = { ...exit, studentVmMs: this.#executionBudget?.elapsedMs };
    const report = {
      ...this.#exitValue,
      output: this.#output,
      studentVmMs: this.#reportedTime("exit"),
    };
    const tornDown = () => {
      this.torndown = true;
      this.#exit?.(report);
    };
    const teardownMs = this.#runtime.teardownMs[this.options.role];
    if (teardownMs === 0) tornDown();
    else this.#runtime.clock.after(teardownMs, tornDown);
  }

  #dead<T>(): Outcome<T> | undefined {
    return this.#exitValue === undefined ? undefined : { ok: false, failure: { kind: "crashed" } };
  }

  compile(
    source: string,
  ): Promise<
    | Outcome<never>
    | Outcome<
        | { ok: true; artifact: Uint8Array; diagnostics: CompileDiagnostic[] }
        | { ok: false; diagnostics: CompileDiagnostic[] }
      >
  > {
    if (source.includes("SYNTAX ERROR")) {
      this.#output.push(["stderr", "compiler stderr\n"]);
      return Promise.resolve({
        ok: true,
        value: { ok: false, diagnostics: [{ severity: "error", message: "syntax error" }] },
      });
    }
    if (source.includes("COMPILE HANG")) return new Promise(() => undefined);
    return Promise.resolve({
      ok: true,
      value: {
        ok: true,
        artifact: bytes(source),
        diagnostics: [{ severity: "warning", message: "warning" }],
      },
    });
  }

  load(
    artifact: Artifact,
    _timeoutMs: number,
    executionBudgetMs: number,
  ): Promise<Outcome<undefined>> {
    if (!(artifact instanceof Uint8Array)) throw new Error("not a fake artifact");
    const dead = this.#dead<undefined>();
    if (dead !== undefined) return Promise.resolve(dead);
    this.loaded = str(artifact);
    this.loads++;
    this.#executionBudget = new ExecutionBudget(executionBudgetMs, this.#runtime.clock);
    return Promise.resolve({ ok: true, value: undefined });
  }

  #reportedTime(operation: keyof FakeRuntime["reportedTimes"]) {
    if (this.#executionBudget === undefined) return undefined;
    return this.#runtime.reportedTimes[operation] ?? this.#executionBudget.elapsedMs;
  }

  async call(payload: Uint8Array): Promise<VmCallOutcome> {
    const outcome = await this.#callStudent(payload);
    return {
      ...outcome,
      studentVmMs: this.#exitValue?.studentVmMs ?? this.#reportedTime("call"),
    };
  }

  async #callStudent(payload: Uint8Array): Promise<Outcome<Uint8Array>> {
    const dead = this.#dead<Uint8Array>();
    if (dead !== undefined) return dead;
    if (this.#executionBudget === undefined) {
      return { ok: false, failure: { kind: "protocol_error" } };
    }
    const command = str(payload);
    const result = await this.#executionBudget.run(() => this.#execute(command));
    if (result !== EXPIRED) return result;
    this.#stop({ reason: "timeout" });
    return { ok: false, failure: { kind: "timeout" } };
  }

  #execute(command: string): Promise<Outcome<Uint8Array>> {
    if (command.startsWith("delay:")) {
      return this.#runtime
        .delay(Number(command.slice(6)))
        .then(() => ({ ok: true, value: bytes("ok") }));
    }
    if (command === "hang") {
      return new Promise((resolve) => {
        void this.exited.then(() => {
          resolve({ ok: false, failure: { kind: "crashed", detail: "disposed" } });
        });
      });
    }
    if (command === "crash") {
      this.#output.push(["stderr", "crash report\n"]);
      this.#stop({ reason: "crashed", detail: "halt" });
      return Promise.resolve({ ok: false, failure: { kind: "crashed", detail: "halt" } });
    }
    if (command.startsWith("print:")) this.#output.push(["stdout", command.slice(6)]);
    if (command.startsWith("put:")) this.#memory = command.slice(4);
    if (command === "get") return Promise.resolve({ ok: true, value: bytes(this.#memory) });
    const reply = command.startsWith("echo:")
      ? command.slice(5)
      : command.startsWith("big:")
        ? "a".repeat(Number(command.slice(4)))
        : `loaded=${this.loaded ?? ""}`;
    return Promise.resolve({ ok: true, value: bytes(reply) });
  }

  compileGrader(code: GraderCode): Promise<Outcome<GraderBuild>> {
    this.#runtime.graderBuilds++;
    const script = this.#runtime.graders.get(code.source);
    if (code.source.includes("GRADER ERROR") || script === undefined) {
      return Promise.resolve({ ok: true, value: { ok: false, error: "line 1: syntax error" } });
    }
    const build = { source: code.source, include: code.include.map((f) => f.fileName) };
    const tests = script.map(({ name, maxScore, required, timeoutMs, graderTimeoutMs }) => ({
      name,
      maxScore: maxScore ?? 1,
      ...(required === undefined ? {} : { required }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(graderTimeoutMs === undefined ? {} : { graderTimeoutMs }),
    }));
    return Promise.resolve({
      ok: true,
      value: {
        ok: true,
        artifact: bytes(JSON.stringify(build)),
        tests,
        ...(this.#runtime.splitIncludes && {
          modules: code.include.map((file) => bytes(file.source)),
        }),
      },
    });
  }

  async runGrader(
    artifact: Uint8Array,
    index: number,
    host: GraderHost,
  ): Promise<Outcome<GraderRun>> {
    const dead = this.#dead<GraderRun>();
    if (dead !== undefined) return dead;
    const build = JSON.parse(str(artifact)) as { source: string; include: string[] };
    this.#runtime.includes.push(build.include);
    const test = this.#runtime.graders.get(build.source)?.[index];
    if (test === undefined) return { ok: true, value: { ok: false, error: "no such test" } };
    this.#lastTestResets = test.reset ?? true;
    try {
      await test.run(host, index);
      return { ok: true, value: { ok: true } };
    } catch (error) {
      return { ok: true, value: { ok: false, error: String(error) } };
    } finally {
      if (test.stop === true) this.#stop({ reason: "output_limit" });
    }
  }

  async recycle(reset: boolean): Promise<Outcome<Recycled>> {
    if (this.#runtime.recycleMs > 0) await this.#runtime.delay(this.#runtime.recycleMs);
    const dead = this.#dead<Recycled>();
    if (dead !== undefined) return dead;
    this.recycles++;
    let reusable = true;
    if (reset) {
      this.resets++;
      this.#memory = "";
      this.loaded = undefined;
      reusable = this.#runtime.canReset && this.#lastTestResets;
    }
    const studentVmMs = this.#reportedTime("recycle");
    this.#executionBudget = undefined;
    const output = this.#output.splice(0);
    return { ok: true, value: { reusable, output, studentVmMs } };
  }

  dispose(): void {
    this.#stop({ reason: "disposed" });
  }
}
