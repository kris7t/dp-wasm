/**
 * The observation layer of the `leases` replay: the coordinator's code (a
 * job's `Leases`, with its `JobVms` core, and the `HostSession` of its
 * student host), over a channel the replay scripts, driven by a trace's
 * actions; and what it shows of its state, in the model's terms. The only
 * part of the replay that follows the code when it changes.
 */
import assert from "node:assert/strict";

import type {
  Channel,
  HostControl,
  JobHosts,
  StartedHost,
  Vm,
  VmExit,
  VmOptions,
} from "@dp-wasm/core";

import type { Outcome as CoreOutcome } from "../../src/job/job-vms.ts";
import { type Lease, Leases } from "../../src/job/leases.ts";
import type { C2H, H2C, Outcome, Reason, State } from "./leases-model.ts";
import type { Driver, Observed } from "./leases-observed.ts";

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

const REASONS: Record<VmExit["reason"], Reason> = {
  disposed: "Disposed",
  crashed: "Crashed",
  timeout: "Timeout",
  output_limit: "OutputLimit",
  host_lost: "HostLost",
  unconfirmed: "Unconfirmed",
};
const WIRE_REASONS = Object.fromEntries(
  Object.entries(REASONS).map(([wire, model]) => [model, wire]),
) as Record<Reason, VmExit["reason"]>;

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
 * The job's one student host, as a host process is: started on the job's
 * first lease (prepared ahead here, as the model starts with it), and
 * stopped on purpose once the job's VMs are gone, which releasing then
 * waits for (`PoolJob.release`).
 */
class ScriptedHosts implements JobHosts {
  readonly channel = new ScriptedChannel();
  control: HostControl | undefined;
  readonly released = Promise.withResolvers<undefined>();
  releasing = false;

  turn(): Promise<void> {
    return Promise.resolve();
  }

  start() {
    const host: StartedHost = {
      channel: this.channel,
      // A student host process: no grader requests.
      session: { graderRequests: 0 },
      attach: (control) => {
        this.control = control;
      },
      tearDown: () => undefined,
    };
    return { ready: Promise.resolve(host), gone: new Promise<never>(() => undefined) };
  }

  release(): Promise<void> {
    this.releasing = true;
    this.host.stop();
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

  constructor() {
    // The model starts with the host there.
    this.leases.prepare("student");
  }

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
      this.channel.deliver(this.#wire(message));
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

  #lease(id: number): LeaseEntry {
    const entry = this.#leases[id];
    assert.ok(entry, `lease ${String(id)} exists`);
    return entry;
  }

  /** The request id of the request the coordinator sent, or one never sent. */
  #requestId(method: "lease" | "dispose", vmId: number): number {
    const request = this.#requests().find((r) => r.method === method && r.params.vmId === vmId);
    return request?.id ?? 1_000_000 + vmId;
  }

  #requests(): { id: number; method: string; params: { vmId: number } }[] {
    return this.channel.sent as { id: number; method: string; params: { vmId: number } }[];
  }

  /** A model message, as it goes over the wire. */
  #wire(message: H2C): unknown {
    if (message === "Garbage") return { t: "nonsense" };
    if (message === "Request") return { t: "req", id: 0, method: "graderRequest", params: {} };
    if (message === "Oversized") throw new Error("not a message");
    switch (message.tag) {
      case "LeaseOk":
        return { t: "res", id: this.#requestId("lease", message.value), ok: true, result: null };
      case "LeaseErr":
        return {
          t: "res",
          id: this.#requestId("lease", message.value),
          ok: false,
          error: "refused",
        };
      case "DisposeOk":
        return { t: "res", id: this.#requestId("dispose", message.value), ok: true, result: null };
      case "DisposeErr":
        return {
          t: "res",
          id: this.#requestId("dispose", message.value),
          ok: false,
          error: "refused",
        };
      case "Exited":
        return {
          t: "evt",
          name: "exited",
          params: { vmId: message.value.id, exit: { reason: WIRE_REASONS[message.value.reason] } },
        };
      case "ExitedInvalid":
        return {
          t: "evt",
          name: "exited",
          params: { vmId: message.value, exit: { reason: "bogus" } },
        };
    }
  }

  observe(): Observed {
    const { core } = this.leases;
    const session = this.leases.session(0);
    assert.ok(session, "the host started");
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
      peerClosed: session.peerClosed,
      ended: this.channel.ended,
      scopeClosed: core.stopped !== undefined,
      closedExit: REASONS[session.closedExit.reason],
      release: RELEASES[core.release],
      cleanup: core.cleanup === undefined ? "NoCleanup" : CLEANUPS[core.cleanup.kind],
    };
  }
}
