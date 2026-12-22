/**
 * VMs leased from host processes (or the browser's host workers), as a pool
 * hands them out.
 */
import type { Clock } from "./deadline.ts";
import type { GraderHost } from "./grader.ts";
import {
  type Artifact,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  hostName,
  type Outcome,
  type Recycled,
  type Vm,
  type VmCallOutcome,
  type VmExit,
  type VmRole,
} from "./vm.ts";

/**
 * How long a disposed VM may take to stop before its host process is killed:
 * longer than a host process gives a VM's threads before it exits by itself
 * (see `host-process.ts`).
 */
export const VM_STOP_MS = 10_000;

/**
 * How a host's teardown ended: `complete` once nothing of it can remain and
 * all it held is released; otherwise, why that can't be told (its process
 * may still run).
 */
export type Teardown = { complete: true } | { complete: false; reason: string };

/** What a {@link HostedVm} needs of its host process. */
export interface VmHost {
  readonly role: VmRole;
  /** Stops the host: on purpose without a `reason`, else as lost. */
  kill(reason?: string): void;
  /** Resolves once the host is torn down, with how that ended. */
  readonly torndown: Promise<Teardown>;
}

/**
 * A VM from a host process. Its exit after {@link dispose} is bounded here,
 * where it is trusted, not by the host: a host that hasn't stopped the VM
 * within `VM_STOP_MS` is killed, even if it still answers heartbeats.
 *
 * A VM with a host process of its own (`ownsHost`) has the process killed
 * when it exits, and reports its exit once the coordinator has torn the
 * process down, so that nothing that ran in it remains: not on the host's
 * word. If that can't be confirmed, it ended `unconfirmed` (see `Vm.exited`).
 */
export class HostedVm implements Vm {
  readonly runtime: string;
  readonly exited: Promise<VmExit>;
  readonly #vm: Vm;
  readonly #clock: Clock;
  readonly #host: VmHost;
  readonly #log: (message: string) => void;
  #disposed = false;

  constructor(
    vm: Vm,
    host: VmHost,
    { ownsHost, log, clock }: { ownsHost: boolean; clock: Clock; log: (message: string) => void },
  ) {
    this.#clock = clock;
    this.#vm = vm;
    this.#host = host;
    this.#log = log;
    this.runtime = vm.runtime;
    this.exited = !ownsHost
      ? vm.exited
      : // What the host reports is not enough: the coordinator tears it down.
        vm.exited.then(async (exit): Promise<VmExit> => {
          host.kill();
          const teardown = await host.torndown;
          if (teardown.complete) return exit;
          const name = hostName(host.role);
          return {
            ...exit,
            reason: "unconfirmed",
            detail: `the ${name} host process may still run: ${teardown.reason}`,
          };
        });
  }

  compile(source: string, fileName: string, timeoutMs: number): Promise<Outcome<CompileOutcome>> {
    return this.#vm.compile(source, fileName, timeoutMs);
  }

  load(artifact: Artifact, timeoutMs: number, executionBudgetMs: number) {
    return this.#vm.load(artifact, timeoutMs, executionBudgetMs);
  }

  call(payload: Uint8Array): Promise<VmCallOutcome> {
    return this.#vm.call(payload);
  }

  compileGrader(code: GraderCode, timeoutMs: number): Promise<Outcome<GraderBuild>> {
    return this.#vm.compileGrader(code, timeoutMs);
  }

  runGrader(
    artifact: Uint8Array,
    test: number,
    host: GraderHost,
    timeoutMs: number,
    modules?: readonly Uint8Array[],
  ) {
    return this.#vm.runGrader(artifact, test, host, timeoutMs, modules);
  }

  recycle(reset: boolean, timeoutMs: number): Promise<Outcome<Recycled>> {
    return this.#vm.recycle(reset, timeoutMs);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#vm.dispose();
    const stopped = this.#clock.after(VM_STOP_MS, () => {
      const reason = `a VM didn't stop within ${String(VM_STOP_MS)} ms`;
      this.#log(`killed a ${this.#host.role} host process: ${reason}`);
      this.#host.kill(`killed: ${reason}`);
    });
    void this.#vm.exited.then(stopped, stopped);
  }
}
