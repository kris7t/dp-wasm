/**
 * Replays traces of the `leases` model (spec/leases.qnt) against the
 * coordinator's code: `Leases`, `VmScope`, `RemoteVmProvider` and `RpcPeer`,
 * over a channel the replay scripts, with the host's messages taken from the
 * trace (an honest host's, or a compromised one's). After each step, and
 * once no microtask is left, what the code shows of its state must be what
 * the model's state says.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type Channel,
  HOST_EXITED,
  type HostLosses,
  HostLostError,
  RemoteVmProvider,
  RpcPeer,
  type Vm,
  type VmExit,
  type VmOptions,
  type VmOwner,
  type VmProvider,
} from "@dp-wasm/core";

import { type Cleanup, Leases } from "../../src/job/leases.ts";
import type { Lease } from "../../src/owner.ts";
import { modelTraces, type Trace } from "./itf.ts";
import {
  type Actions,
  type C2H,
  type Exit,
  type H2C,
  type Outcome,
  Picks,
  type Reason,
  State,
} from "./leases-model.ts";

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

/**
 * Sees each lease of `inner`, in order: how it settled, in the model's terms
 * (the model's outcome is the provider's, which the caller may see as given
 * up if the scope closed meanwhile), and how its VM ended.
 */
class ObservedProvider implements VmProvider {
  readonly outcomes: Outcome[] = [];
  readonly exits: (VmExit | undefined)[] = [];
  readonly #inner: VmProvider;

  constructor(inner: VmProvider) {
    this.#inner = inner;
  }

  lease(runtime: string, options: VmOptions, owner: VmOwner): Promise<Vm> {
    const id = this.exits.length;
    this.exits.push(undefined);
    this.outcomes.push("Pending");
    const leasing = this.#inner.lease(runtime, options, {
      signal: owner.signal,
      adopt: (vm) => {
        void vm.exited.then((exit) => {
          this.exits[id] = exit;
        });
        return owner.adopt(vm);
      },
    });
    leasing.then(
      () => {
        this.outcomes[id] = "HandedOut";
      },
      (error: unknown) => {
        this.outcomes[id] = failure(error, owner.signal);
      },
    );
    return leasing;
  }

  onHostLost(handler: (losses: HostLosses) => void): void {
    this.#inner.onHostLost?.(handler);
  }

  close(): Promise<void> {
    return this.#inner.close();
  }
}

class GivenUp extends Error {}

/** How a lease failed, in the model's terms. */
function failure(error: unknown, signal: AbortSignal): Outcome {
  if (signal.aborted && error === signal.reason) return "GivenUp";
  if (error instanceof HostLostError) return "FailedLost";
  if (error instanceof Error && error.message === "its host was stopped") return "FailedStopped";
  return "FailedError";
}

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

/** What the replay compares after each step. */
interface Observed {
  nextId: number;
  leases: { outcome: Outcome; exit: Exit }[];
  sent: C2H[];
  chanClosed: boolean;
  peerClosed: boolean;
  ended: boolean;
  scopeClosed: boolean;
  closedExit: Reason;
  release: State["c"]["release"];
  cleanup: State["c"]["cleanup"];
}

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

/** The coordinator's code, set up as a pool job's, and driven by a trace's actions. */
class Coordinator implements Actions<void> {
  readonly channel = new ScriptedChannel();
  readonly provider: RemoteVmProvider;
  readonly observed: ObservedProvider;
  readonly leases: Leases;
  readonly #leases: LeaseEntry[] = [];
  #release: "NotReleased" | "Releasing" | "Released" | "ReleaseFailed" = "NotReleased";
  readonly #released = Promise.withResolvers<undefined>();
  #cleanup: Cleanup | undefined;
  /** The state before the step being replayed. */
  before!: State;

  constructor() {
    // As `HostProcess` attaches a student host process: a breach kills it,
    // with a reason (`kill(reason)`: lost, and the channel closes).
    const peer = new RpcPeer(this.channel, {
      maxIncomingRequests: 0,
      onViolation: (reason) => {
        this.provider.lose(reason);
        this.channel.close();
      },
    });
    this.provider = new RemoteVmProvider(peer, { graderRequests: false });
    this.observed = new ObservedProvider(this.provider);
    this.peer = peer;
    // As `PoolJob` releases: it stops the host process on purpose
    // (`HostProcess.kill()`), then waits for its teardown.
    this.leases = new Leases(this.observed, "fake", {
      release: () => {
        this.#release = "Releasing";
        this.provider.stop();
        this.channel.close();
        return this.#released.promise;
      },
    });
  }

  readonly peer: RpcPeer;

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

  #scopeReason(): unknown {
    try {
      this.leases.throwIfStopped();
      return undefined;
    } catch (error) {
      return error;
    }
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
    void this.leases.close().then((cleanup) => {
      this.#cleanup = cleanup;
    });
  }

  cReleased({ ok }: { ok: boolean }): void {
    if (ok) this.#released.resolve(undefined);
    else this.#released.reject(new Error("its teardown failed"));
    this.#release = ok ? "Released" : "ReleaseFailed";
  }

  cReceive(): void {
    const message = this.before.h2c[0];
    assert.ok(message !== undefined, "a message to receive");
    if (message === "Oversized") {
      // `streamChannel` refuses it from its header: `onInvalid` kills the
      // host (`kill(reason)`), and the channel ends at once.
      this.provider.lose("killed: a message over the bound");
      this.channel.close();
      this.channel.end();
    } else {
      this.channel.deliver(this.#wire(message));
    }
  }

  cEof({ exited }: { exited: boolean }): void {
    // `HostProcess` learns of its process exiting (`child.once("exit")`).
    if (exited) this.provider.lose(HOST_EXITED);
    // The host closed its end: `streamChannel` closes this one.
    this.channel.close();
  }

  cEnd(): void {
    this.channel.end();
  }

  cStop(): void {
    // The pool closes: `HostProcess.dispose()`.
    this.provider.stop();
    this.channel.close();
  }

  cKill(): void {
    // A bound ran out: `HostProcess.kill(reason)`.
    this.provider.lose("killed: stopped answering");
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
    const scopeClosed = this.#scopeReason() !== undefined;
    return {
      nextId: this.#leases.length,
      leases: this.#leases.map((entry, id) => {
        const exit = this.observed.exits[id];
        const outcome = this.observed.outcomes[id] ?? "Pending";
        // The caller gets the VM exactly if the provider handed it out.
        if (outcome === "Pending")
          assert.equal(entry.got, "nothing", `lease ${String(id)} is pending`);
        else
          assert.equal(
            entry.got === "vm",
            outcome === "HandedOut",
            `lease ${String(id)}: ${outcome}`,
          );
        return {
          outcome,
          exit: exit === undefined ? "NoExit" : { tag: "Ended", value: REASONS[exit.reason] },
        };
      }),
      sent: this.#requests().map((r): C2H => ({
        tag: r.method === "lease" ? "Lease" : "Dispose",
        value: r.params.vmId,
      })),
      chanClosed: this.channel.closed,
      peerClosed: this.peer.closed,
      ended: this.channel.ended,
      scopeClosed,
      closedExit: REASONS[this.provider.closedExit.reason],
      release: this.#release,
      cleanup: this.#cleanup === undefined ? "NoCleanup" : CLEANUPS[this.#cleanup.kind],
    };
  }
}

/** What the model's state says the code shows; `sent` is all the coordinator sent so far. */
function expected(state: State, sent: C2H[]): Observed {
  const { c } = state;
  return {
    nextId: c.nextId,
    leases: [...c.leases.entries()]
      .filter(([id]) => id < c.nextId)
      .sort(([a], [b]) => a - b)
      .map(([, l]) => ({ outcome: l.outcome, exit: l.exit })),
    sent,
    chanClosed: c.peer.chanClosed,
    peerClosed: c.peer.peerClosed,
    ended: c.peer.ended,
    scopeClosed: c.scopeClosed,
    closedExit: c.ending === "Stopped" ? "Disposed" : "HostLost",
    release: c.release,
    cleanup: c.cleanup,
  };
}

/** Lets the code run until no microtask is left. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function step(coordinator: Coordinator, action: string, picks: Picks): void {
  const actions = coordinator as unknown as Record<string, (picks: Picks) => void>;
  const handler = actions[action];
  assert.ok(handler, `an action of the model: ${action}`);
  handler.call(coordinator, picks);
}

async function replay(trace: Trace): Promise<void> {
  const coordinator = new Coordinator();
  const sent: C2H[] = [];
  let before: State | undefined;
  for (const [index, raw] of trace.states.entries()) {
    const state = State.parse(raw.vars);
    const picks = Picks.parse(raw.picks);
    if (before !== undefined) {
      coordinator.before = before;
      step(coordinator, raw.action, picks);
      // A coordinator step appends what it sends to `c2h`.
      if (raw.action.startsWith("c")) sent.push(...state.c2h.slice(before.c2h.length));
    }
    await settle();
    assert.deepEqual(
      coordinator.observe(),
      expected(state, sent),
      `step ${String(index)} (${raw.action} ${JSON.stringify(raw.picks)}) of ${trace.file}`,
    );
    before = state;
  }
}

void describe("replaying the leases model against the coordinator", () => {
  const traces = modelTraces({
    file: "leases_instances.qnt",
    main: "leases_sim",
    seed: 1,
    traces: 2000,
    maxSteps: 40,
  });
  for (const [index, trace] of traces.entries()) {
    const honest = trace.states[0]?.vars["honest"] === true;
    void it(`trace ${String(index)} (${honest ? "honest" : "compromised"} host)`, () =>
      replay(trace));
  }
});
