/**
 * A scriptable runtime for testing the job runner without Wasm.
 *
 * - `compile`: a source containing "SYNTAX ERROR" fails; the artifact is the source.
 * - `call`: the payload is a command: `echo:<text>`, `hang`, `crash`, `print:<text>`.
 * - `runGrader`: the grader source names a script registered in `graders`;
 *   the included files' names are recorded in `includes`.
 */
import type { GraderHost } from "@dp-wasm/protocol";

import type { GraderCode, Outcome, RuntimeAdapter, Vm, VmExit, VmOptions } from "@dp-wasm/core";

export type GraderScript = (host: GraderHost, info: Uint8Array | null) => Promise<void>;

const text = new TextDecoder();
export const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
export const str = (value: Uint8Array): string => text.decode(value);

export class FakeRuntime implements RuntimeAdapter {
  readonly id = "fake";
  boots = 0;
  readonly vms: FakeVm[] = [];
  readonly graders = new Map<string, GraderScript>();
  readonly includes: string[][] = [];

  boot(options: VmOptions): Promise<Vm> {
    this.boots++;
    const vm = new FakeVm(this, options);
    this.vms.push(vm);
    return Promise.resolve(vm);
  }
}

export class FakeVm implements Vm {
  readonly runtime = "fake";
  readonly exited: Promise<VmExit>;
  readonly options: VmOptions;
  loaded: string | undefined;
  #exit: ((exit: VmExit) => void) | undefined;
  #exitValue: VmExit | undefined;
  #output = "";
  readonly #runtime: FakeRuntime;

  constructor(runtime: FakeRuntime, options: VmOptions) {
    this.#runtime = runtime;
    this.options = options;
    this.exited = new Promise((resolve) => {
      this.#exit = resolve;
    });
  }

  get alive(): boolean {
    return this.#exitValue === undefined;
  }

  #stop(exit: VmExit): void {
    if (this.#exitValue !== undefined) return;
    this.#exitValue = exit;
    this.#exit?.(exit);
  }

  #dead<T>(): Outcome<T> | undefined {
    return this.#exitValue === undefined ? undefined : { ok: false, failure: { kind: "crashed" } };
  }

  compile(
    source: string,
  ): Promise<
    | Outcome<never>
    | Outcome<
        | { ok: true; artifact: Uint8Array; info: Uint8Array; diagnostics: string[] }
        | { ok: false; diagnostics: string[] }
      >
  > {
    if (source.includes("SYNTAX ERROR")) {
      return Promise.resolve({
        ok: true,
        value: { ok: false, diagnostics: ["line 1: syntax error"] },
      });
    }
    if (source.includes("COMPILE HANG")) return new Promise(() => undefined);
    return Promise.resolve({
      ok: true,
      value: { ok: true, artifact: bytes(source), info: bytes("info"), diagnostics: ["warning"] },
    });
  }

  load(artifact: Uint8Array): Promise<Outcome<undefined>> {
    this.loaded = str(artifact);
    return Promise.resolve({ ok: true, value: undefined });
  }

  call(payload: Uint8Array): Promise<Outcome<{ payload: Uint8Array; output: string }>> {
    const dead = this.#dead<{ payload: Uint8Array; output: string }>();
    if (dead !== undefined) return Promise.resolve(dead);
    const command = str(payload);
    if (command === "hang") {
      return new Promise((resolve) => {
        void this.exited.then(() => {
          resolve({ ok: false, failure: { kind: "crashed", detail: "disposed" } });
        });
      });
    }
    if (command === "crash") {
      this.#output += "crash report\n";
      this.#stop({ reason: "crashed", detail: "halt" });
      return Promise.resolve({ ok: false, failure: { kind: "crashed", detail: "halt" } });
    }
    if (command.startsWith("print:")) this.#output += command.slice(6);
    const reply = command.startsWith("echo:") ? command.slice(5) : `loaded=${this.loaded ?? ""}`;
    return Promise.resolve({ ok: true, value: { payload: bytes(reply), output: "call output" } });
  }

  async runGrader(
    code: GraderCode,
    info: Uint8Array | null,
    host: GraderHost,
  ): Promise<Outcome<{ ok: true } | { ok: false; error: string }>> {
    this.#runtime.includes.push(code.include.map((f) => f.fileName));
    const script = this.#runtime.graders.get(code.source);
    if (script === undefined) return { ok: true, value: { ok: false, error: "no such grader" } };
    try {
      await script(host, info);
      return { ok: true, value: { ok: true } };
    } catch (error) {
      return { ok: true, value: { ok: false, error: String(error) } };
    }
  }

  takeOutput(): Promise<string> {
    const output = this.#output;
    this.#output = "";
    return Promise.resolve(output);
  }

  dispose(): void {
    this.#stop({ reason: "disposed" });
  }
}
