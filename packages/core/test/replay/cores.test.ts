/**
 * Replays traces of the `leases` model against the coordinator's cores
 * themselves: a `JobVms` and the `HostSession` of its host, in one mailbox,
 * with no shell. Each action of the model posts the outside event it
 * stands for, as the shells do; after it, the cores' whole state, and what
 * the session sent, must be the model's (job_vms.qnt, host_session.qnt).
 * The end-to-end replay (`leases.test.ts`) checks the shells around them.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HostSession,
  type LeaseState as CoreLeaseState,
  Mailbox,
  type RpcMessage,
  type SessionMessage,
  type VmExit,
  type VmOptions,
} from "@dp-wasm/core";

import { JobVms, type JobVmsMessage, type Outcome as CoreOutcome } from "../../src/job/job-vms.ts";
import { modelTraces, type Trace } from "./itf.ts";
import {
  type Actions,
  type C2H,
  type Exit,
  type Failure,
  type Job,
  type LeaseState,
  type Outcome,
  Picks,
  type Req,
  type Session,
  State,
} from "./leases-model.ts";
import { onTheWire, REASONS } from "./wire.ts";

const OPTIONS: VmOptions = {
  role: "student",
  memoryBytes: 1 << 20,
  outputBytes: 1 << 10,
  payloadBytes: 1 << 10,
  artifactBytes: 1 << 10,
};

const OUTCOMES: Record<CoreOutcome, Outcome> = {
  pending: "Pending",
  handedOut: "HandedOut",
  givenUp: "GivenUp",
  failedLost: "FailedLost",
  failedStopped: "FailedStopped",
  failedError: "FailedError",
};

const FAILURES: Record<Exclude<CoreLeaseState, "pending" | "handedOut">, Failure> = {
  givenUp: "FGivenUp",
  lost: "FLost",
  stopped: "FStopped",
  refused: "FRefused",
};

const RELEASES = {
  notReleased: "NotReleased",
  releasing: "Releasing",
  released: "Released",
  releaseFailed: "ReleaseFailed",
} as const;

const CLEANUPS = { clean: "Clean", lost: "CleanupLost", failed: "CleanupFailed" } as const;

const TURNS = { none: "TNone", asked: "TAsked", granted: "TGranted" } as const;

const HOST_STATES = {
  queued: "HostQueued",
  starting: "HostStarting",
  started: "HostStarted",
  failed: "HostFailed",
} as const;

const noop = (): undefined => undefined;

function exitOf(exit: VmExit | undefined): Exit {
  return exit === undefined ? "NoExit" : { tag: "Ended", value: REASONS[exit.reason] };
}

function leaseState(state: CoreLeaseState): LeaseState {
  if (state === "pending") return "LPending";
  if (state === "handedOut") return "LHandedOut";
  return { tag: "LFailed", value: FAILURES[state] };
}

function req({ kind, vmId }: { kind: string; vmId?: number }): Req {
  assert.ok(vmId !== undefined, `a request about a VM: ${kind}`);
  return { tag: kind === "lease" ? "LeaseReq" : "DisposeReq", value: vmId };
}

/** What the replay compares after each step. */
interface Cores {
  job: Omit<Job, "leases"> & {
    leases: Job["leases"] extends Map<number, infer L> ? L[] : never;
  };
  session: Omit<Session, "vms"> & {
    vms: (Session["vms"] extends Map<number, infer V> ? V : never)[];
  };
  chanClosed: boolean;
  sent: C2H[];
}

/** A job's `JobVms` and its host's `HostSession`, in one mailbox, driven by a trace's actions. */
class CoreDriver implements Actions<void> {
  readonly #mailbox = new Mailbox();
  readonly job: JobVms;
  readonly session: HostSession<number>;
  /** The channel's end is closed: sending fails. */
  chanClosed = false;
  readonly sent: RpcMessage[] = [];
  /** The model's state before the action being taken. */
  before!: State;
  released = false;
  hostStarted = false;

  constructor() {
    const toJob = (message: JobVmsMessage) => {
      this.#mailbox.post(() => {
        this.job.receive(message);
      });
    };
    const toSession = (message: SessionMessage<number>) => {
      this.#mailbox.post(() => {
        this.session.receive(message);
      });
    };
    this.job = new JobVms(
      {
        // The job gets its turn, and its host starts, when the trace says.
        askTurn: noop,
        startHost: (host) => {
          this.starting = host;
        },
        cancelHost: noop,
        toHost: (_host, message) => {
          toSession(message);
        },
        handedOut: noop,
        failed: noop,
        exited: noop,
        gone: noop,
        // As `PoolJob` releases: it stops the host on purpose (one still
        // starting, as it starts).
        release: () => {
          this.released = true;
          if (this.hostStarted) toSession({ type: "stop" });
        },
        closed: noop,
        startTimer: noop,
        stopTimer: noop,
        log: noop,
      },
      { runtime: "fake" },
    );
    this.session = new HostSession<number>(
      {
        send: (message) => {
          if (this.chanClosed) return false;
          this.sent.push(message);
          return true;
        },
        close: () => {
          this.chanClosed = true;
        },
        tearDown: noop,
        leased: (lease) => {
          toJob({ type: "leased", lease });
        },
        leaseFailed: (lease, failure) => {
          toJob({ type: "leaseFailed", lease, failure });
        },
        exited: (lease, exit) => {
          toJob({ type: "exited", lease, exit });
        },
        rejected: (rejections) => {
          toJob({ type: "rejected", rejections });
        },
        lost: (reason) => {
          toJob({ type: "hostLost", host: this.#host(), reason });
        },
        operationDone: noop,
        request: noop,
        startTimer: noop,
        stopTimer: noop,
        log: noop,
        later: toSession,
      },
      { role: "student", graderRequests: 0 },
    );
    this.toJob = toJob;
    this.toSession = toSession;
  }

  readonly toJob: (message: JobVmsMessage) => void;
  readonly toSession: (message: SessionMessage<number>) => void;

  init(): void {
    // Nothing to do: the cores start as the model does.
  }

  cLease(): void {
    this.toJob({ type: "lease", lease: this.before.job.nextLease, options: OPTIONS });
  }

  cGiveUp({ id }: { id: number }): void {
    this.toJob({ type: "giveUp", lease: id, reason: new Error("given up") });
  }

  cDispose({ id }: { id: number }): void {
    this.toJob({ type: "dispose", lease: id });
  }

  cClose(): void {
    this.toJob({ type: "close" });
  }

  cReleased({ ok }: { ok: boolean }): void {
    this.toJob(ok ? { type: "released" } : { type: "released", error: "its teardown failed" });
  }

  cReceive(): void {
    const message = this.before.h2c[0];
    assert.ok(message !== undefined, "a message to receive");
    if (message === "Oversized") {
      this.toSession({ type: "kill", reason: "killed: a message over the bound" });
      this.chanClosed = true;
      this.toSession({ type: "ended" });
    } else {
      this.toSession({ type: "received", message: onTheWire(message, this.sent) });
    }
  }

  cEof({ exited }: { exited: boolean }): void {
    if (exited) this.toSession({ type: "exited" });
    this.chanClosed = true;
  }

  cEnd(): void {
    this.toSession({ type: "ended" });
  }

  cStop(): void {
    this.toSession({ type: "stop" });
  }

  cKill(): void {
    this.toSession({ type: "kill", reason: "killed: stopped answering" });
  }

  // The host's steps: what it sends is in the trace, and reaches the cores in `cReceive`.
  readonly hReceive = noop;
  readonly hCreate = noop;
  readonly hBootOk = noop;
  readonly hBootReject = noop;
  readonly hVmEnds = noop;
  readonly hVmStopped = noop;
  readonly hEof = noop;
  readonly xSend = noop;
  readonly xReceive = noop;
  readonly xClose = noop;

  eTurnGranted(): void {
    this.toJob({ type: "turnGranted" });
  }

  eTurnFailed(): void {
    this.toJob({ type: "turnFailed", error: new Error("process pool is closed") });
  }

  eHostStarted(): void {
    this.hostStarted = true;
    this.toJob({ type: "hostStarted", host: this.#host() });
    if (this.released) this.toSession({ type: "stop" });
  }

  eHostFailed(): void {
    this.toJob({ type: "hostFailed", host: this.#host(), error: new Error("didn't start") });
  }

  /** The job's one host, as the model has it: none before it asked for one, or after its turn failed. */
  #jobHost(job: ReturnType<JobVms["snapshot"]>): Pick<Job, "host" | "waiting"> {
    const id = job.shared.student;
    const host = job.hosts.find((h) => h.id === id);
    if (id === undefined || host === undefined) return { host: "NoHost", waiting: [] };
    return { host: HOST_STATES[host.state], waiting: host.waiting };
  }

  /** The host `JobVms` is starting. */
  #host(): number {
    assert.ok(this.starting !== undefined, "a host starting");
    return this.starting;
  }

  starting: number | undefined;

  observe(): Cores {
    const job = this.job.snapshot();
    const session = this.session.snapshot();
    const ending = session.ending;
    return {
      job: {
        leases: this.job.leases().map(({ outcome, exit, requested, gone }) => ({
          outcome: OUTCOMES[outcome],
          exit: exitOf(exit),
          requested,
          gone,
        })),
        nextLease: this.job.leases().length,
        stopped: job.stopped,
        lost: job.lost,
        unconfirmed: job.unconfirmed,
        closeCalled: job.closeCalled,
        release: RELEASES[job.release],
        cleanup: job.cleanup === undefined ? "NoCleanup" : CLEANUPS[job.cleanup],
        turn: TURNS[job.turn],
        ...this.#jobHost(job),
      },
      session: {
        vms: this.session.vms().map(({ ref, lease, exit, disposing }) => ({
          ref,
          lease: leaseState(lease),
          exit: exitOf(exit),
          disposing,
        })),
        ids: session.ids,
        nextId: session.nextId,
        pending: session.pending.map(req),
        rejected: session.rejected.map(req),
        ending: ending === undefined ? "NoEnding" : "lost" in ending ? "Lost" : "Stopped",
        lostReported: session.lostReported,
        closed: session.closed,
        peerClosed: session.peerClosed,
        ended: session.ended,
      },
      chanClosed: this.chanClosed,
      sent: (this.sent as { method: string; params: { vmId: number } }[]).map((r): C2H => ({
        tag: r.method === "lease" ? "Lease" : "Dispose",
        value: r.params.vmId,
      })),
    };
  }
}

/** The model's state of the cores, as `observe` reads the code's. */
function expected(state: State): Cores {
  const { job, session } = state;
  const byId = <V>(map: Map<number, V>, below: number): V[] =>
    [...map.entries()]
      .filter(([id]) => id < below)
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value);
  return {
    job: { ...job, leases: byId(job.leases, job.nextLease) },
    session: { ...session, vms: byId(session.vms, session.nextId) },
    chanClosed: state.chanClosed,
    sent: state.c2h,
  };
}

/** Lets the code run until no microtask is left. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function replay(trace: Trace): Promise<void> {
  const cores = new CoreDriver();
  const sent: C2H[] = [];
  let before: State | undefined;
  for (const [index, raw] of trace.states.entries()) {
    const state = State.parse(raw.vars);
    const picks = Picks.parse(raw.picks);
    if (before !== undefined) {
      cores.before = before;
      const actions = cores as unknown as Record<string, (picks: Picks) => void>;
      const handler = actions[raw.action];
      assert.ok(handler, `an action of the model: ${raw.action}`);
      handler.call(cores, picks);
      // A coordinator step (not the host's) appends what it sends to `c2h`.
      if (!/^[hx]/.test(raw.action)) sent.push(...state.c2h.slice(before.c2h.length));
    }
    await settle();
    assert.deepEqual(
      cores.observe(),
      { ...expected(state), sent },
      `step ${String(index)} (${raw.action} ${JSON.stringify(raw.picks)}) of ${trace.file}`,
    );
    before = state;
  }
}

void describe("replaying the leases model against the coordinator's cores", () => {
  const traces = modelTraces("leases_sim", 1);
  for (const [index, trace] of traces.entries()) {
    const honest = trace.states[0]?.vars["honest"] === true;
    void it(`trace ${String(index)} (${honest ? "honest" : "compromised"} host)`, () =>
      replay(trace));
  }
});
