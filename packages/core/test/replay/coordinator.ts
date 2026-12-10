/**
 * The observation layer of the `leases` replay: the coordinator's code (a
 * job's `Leases`, with its `JobVms` core, and the `HostSession` of its
 * student host), over a channel the replay scripts, driven by a trace's
 * actions; and what it shows of its state, in the model's terms. The only
 * part of the replay that follows the code when it changes.
 */
import assert from "node:assert/strict";

import type { Channel, HostControl, JobHosts, StartedHost, Vm, VmOptions } from "@dp-wasm/core";

import type { Outcome as CoreOutcome } from "../../src/job/job-vms.ts";
import { type Lease, Leases } from "../../src/job/leases.ts";
import type { C2H, Outcome, State } from "./leases-model.ts";
import type { Driver, Observed } from "./leases-observed.ts";
import { onTheWire, REASONS } from "./wire.ts";

const OPTIONS: VmOptions = {
  role: "student",
  memoryBytes: 1 << 20,
  outputBytes: 1 << 10,
  payloadBytes: 1 << 10,
  artifactBytes: 1 << 10,
};

/** The coordinator's end of a channel, as `streamChannel` behaves, driven by the trace. */
class ScriptedChannel implements Channel {
  readonly sent: unknown[] = [];
  /** Nothing more is sent or received. */
  closed = false;
  /** The close handlers ran. */
  ended = false;
  #handler: ((message: unknown) => void) | undefined;
  readonly #closeHandlers: (() => void)[] = [];

  send(message: unknown): void {
    if (this.closed) throw new Error("channel closed");
    this.sent.push(message);
  }

  onMessage(handler: (message: unknown) => void): void {
    this.#handler = handler;
  }

  onClose(handler: () => void): void {
    if (this.ended) handler();
    else this.#closeHandlers.push(handler);
  }

  /** Closes this end; the close handlers run once what was sent is written out (`end`). */
  close(): void {
    this.closed = true;
  }

  /** A message from the host arrives. */
  deliver(message: unknown): void {
    if (!this.closed) this.#handler?.(message);
  }

  /** What was sent is written out, or the channel failed: the close handlers run. */
  end(): void {
    this.closed = true;
    if (this.ended) return;
    this.ended = true;
    for (const handler of this.#closeHandlers.splice(0)) handler();
  }
}

const OUTCOMES: Record<CoreOutcome, Outcome> = {
  pending: "Pending",
  handedOut: "HandedOut",
  givenUp: "GivenUp",
  failedLost: "FailedLost",
  failedStopped: "FailedStopped",
  failedError: "FailedError",
};

const RELEASES = {
  notReleased: "NotReleased",
  releasing: "Releasing",
  released: "Released",
  releaseFailed: "ReleaseFailed",
} as const;

class GivenUp extends Error {}

const CLEANUPS = { clean: "Clean", lost: "CleanupLost", failed: "CleanupFailed" } as const;

/** A step of the host, which the coordinator's code doesn't see. */
const hostStep = (): undefined => undefined;

/** A lease the replay took, and what became of it. */
interface LeaseEntry {
  lease: Lease;
  giveUp: AbortController;
  /** Whether the caller got the VM, or an error. */
  got: "nothing" | "vm" | "error";
  vm?: Vm;
}

/**
 * The job's one student host, as a pool's host process is: the job gets its
 * turn, and its host starts, when the trace says; once the job's VMs are
 * gone, releasing stops it on purpose (one still starting, as it starts),
 * and waits for its teardown (`PoolJob.release`).
 */
class ScriptedHosts implements JobHosts {
  readonly channel = new ScriptedChannel();
  control: HostControl | undefined;
  readonly released = Promise.withResolvers<undefined>();
  releasing = false;
  turns: PromiseWithResolvers<undefined>[] = [];
  starts: PromiseWithResolvers<StartedHost>[] = [];

  turn(): Promise<void> {
    const turn = Promise.withResolvers<undefined>();
    this.turns.push(turn);
    return turn.promise;
  }

  start() {
    const ready = Promise.withResolvers<StartedHost>();
    this.starts.push(ready);
    return { ready: ready.promise, gone: new Promise<never>(() => undefined) };
  }

  /** The host's process started: its channel is the scripted one. */
  started(): void {
    const ready = this.starts.shift();
    assert.ok(ready, "a host starting");
    ready.resolve({
      channel: this.channel,
      // A student host process: no grader requests.
      session: { graderRequests: 0 },
      attach: (control) => {
        this.control = control;
        // Released meanwhile: what `HostProcess` was told waits until then.
        if (this.releasing) control.stop();
      },
      tearDown: () => undefined,
    });
  }

  release(): Promise<void> {
    this.releasing = true;
    this.control?.stop();
    return this.released.promise;
  }

  get host(): HostControl {
    assert.ok(this.control, "the host started");
    return this.control;
  }
}

/** The coordinator's code, set up as a pool job's, and driven by a trace's actions. */
export class Coordinator implements Driver {
  readonly hosts = new ScriptedHosts();
  readonly channel: ScriptedChannel = this.hosts.channel;
  readonly leases = new Leases(this.hosts, "fake");
  readonly #leases: LeaseEntry[] = [];
  /** The state before the step being replayed. */
  before!: State;

  init(): void {
    // Nothing to do: the code starts as the model does.
  }

  cLease(): void {
    const giveUp = new AbortController();
    const lease = this.leases.lease(OPTIONS, giveUp.signal);
    const entry: LeaseEntry = { lease, giveUp, got: "nothing" };
    this.#leases.push(entry);
    lease.vm.then(
      (vm) => {
        entry.got = "vm";
        entry.vm = vm;
      },
      () => {
        entry.got = "error";
      },
    );
  }

  cGiveUp({ id }: { id: number }): void {
    this.#lease(id).giveUp.abort(new GivenUp());
  }

  cDispose({ id }: { id: number }): void {
    const { vm } = this.#lease(id);
    assert.ok(vm, `VM ${String(id)} was handed out`);
    vm.dispose();
  }

  cClose(): void {
    void this.leases.close();
  }

  cReleased({ ok }: { ok: boolean }): void {
    if (ok) this.hosts.released.resolve(undefined);
    else this.hosts.released.reject(new Error("its teardown failed"));
  }

  cReceive(): void {
    const message = this.before.h2c[0];
    assert.ok(message !== undefined, "a message to receive");
    if (message === "Oversized") {
      // `streamChannel` refuses it from its header: `onInvalid` kills the
      // host (`kill(reason)`), and the channel ends at once.
      this.hosts.host.kill("killed: a message over the bound");
      this.channel.close();
      this.channel.end();
    } else {
      this.channel.deliver(onTheWire(message, this.channel.sent));
    }
  }

  cEof({ exited }: { exited: boolean }): void {
    // `HostProcess` learns of its process exiting (`child.once("exit")`).
    if (exited) this.hosts.host.exited();
    // The host closed its end: `streamChannel` closes this one.
    this.channel.close();
  }

  cEnd(): void {
    this.channel.end();
  }

  cStop(): void {
    // The pool closes: `HostProcess.dispose()`.
    this.hosts.host.stop();
    this.channel.close();
  }

  cKill(): void {
    // A bound ran out: `HostProcess.kill(reason)`.
    this.hosts.host.kill("killed: stopped answering");
    this.channel.close();
  }

  // The host's steps: what it sends is in the trace, and reaches the code in `cReceive`.
  readonly hReceive = hostStep;
  readonly hCreate = hostStep;
  readonly hBootOk = hostStep;
  readonly hBootReject = hostStep;
  readonly hVmEnds = hostStep;
  readonly hVmStopped = hostStep;
  readonly hEof = hostStep;
  readonly xSend = hostStep;
  readonly xReceive = hostStep;
  readonly xClose = hostStep;

  // The pool gives the job its turn, or can't; its host process starts, or doesn't.
  eTurnGranted(): void {
    this.#turn().resolve(undefined);
  }

  eTurnFailed(): void {
    this.#turn().reject(new Error("process pool is closed"));
  }

  eHostStarted(): void {
    this.hosts.started();
  }

  eHostFailed(): void {
    const ready = this.hosts.starts.shift();
    assert.ok(ready, "a host starting");
    ready.reject(new Error("the host process didn't start"));
  }

  #turn(): PromiseWithResolvers<undefined> {
    const turn = this.hosts.turns.shift();
    assert.ok(turn, "a turn asked for");
    return turn;
  }

  #lease(id: number): LeaseEntry {
    const entry = this.#leases[id];
    assert.ok(entry, `lease ${String(id)} exists`);
    return entry;
  }

  #requests(): { id: number; method: string; params: { vmId: number } }[] {
    return this.channel.sent as { id: number; method: string; params: { vmId: number } }[];
  }

  observe(): Observed {
    const { core } = this.leases;
    // The job's one host to have started, if one has: one whose turn failed
    // never did, and the next is numbered after it.
    const session = [0, 1, 2, 3, 4, 5]
      .map((host) => this.leases.session(host))
      .find((found) => found !== undefined);
    const leases = core.leases();
    return {
      nextId: leases.filter((lease) => lease.requested).length,
      leases: leases.map(({ outcome, exit }, id) => {
        const entry = this.#lease(id);
        // The caller gets the VM exactly if it was handed out.
        if (outcome === "pending")
          assert.equal(entry.got, "nothing", `lease ${String(id)} is pending`);
        else
          assert.equal(
            entry.got === "vm",
            outcome === "handedOut",
            `lease ${String(id)}: ${outcome}`,
          );
        return {
          outcome: OUTCOMES[outcome],
          exit: exit === undefined ? "NoExit" : { tag: "Ended", value: REASONS[exit.reason] },
        };
      }),
      sent: this.#requests().map((r): C2H => ({
        tag: r.method === "lease" ? "Lease" : "Dispose",
        value: r.params.vmId,
      })),
      chanClosed: this.channel.closed,
      // No session before the host started: as one whose host is not stopped.
      peerClosed: session?.peerClosed ?? false,
      ended: this.channel.ended,
      scopeClosed: core.stopped !== undefined,
      closedExit: REASONS[session?.closedExit.reason ?? "host_lost"],
      release: RELEASES[core.release],
      cleanup: core.cleanup === undefined ? "NoCleanup" : CLEANUPS[core.cleanup.kind],
    };
  }
}
