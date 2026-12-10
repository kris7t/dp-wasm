/**
 * The VMs of a job attempt (or of compiling a grader), and the hosts they
 * run on: a core (see `mailbox.ts`) that decides everything about them.
 * Its shell (`Leases`) gives the job's code promises, and its hosts'
 * sessions (`HostSession`) are its peers in the same mailbox.
 */
import { MAX_TEXT } from "../bounds.ts";
import { truncate } from "../deadline.ts";
import type { Core } from "../mailbox.ts";
import type { LeaseFailure, Rejection, SessionMessage } from "../remote/session.ts";
import {
  HOST_EXITED,
  HostLostError,
  type HostLosses,
  type ProcessScope,
  TeardownError,
  type VmExit,
  type VmOptions,
  type VmRole,
} from "../vm.ts";

/**
 * How a job's VMs ended, and whether what they held was released: decides
 * whether its result may be published, or it may be graded again.
 *
 * - `clean`: all was released, and no host was lost;
 * - `lost`: all was released, but a host process was lost: the job may be
 *   graded again;
 * - `failed`: something the job ran may still run, or what its VMs held
 *   wasn't released (releasing failed, whatever it failed with): the job
 *   fails, and isn't graded again.
 */
export type Cleanup =
  { kind: "clean" } | { kind: "lost"; losses: HostLosses } | { kind: "failed"; detail: string };

/**
 * How a lease settled: handed out, given up (by the job, or because the job
 * stopped), or failed: its host lost, stopped, or the host's own error (or
 * one starting it).
 */
export type Outcome =
  "pending" | "handedOut" | "givenUp" | "failedLost" | "failedStopped" | "failedError";

/** What a job's VMs are told. Leases and hosts are named by numbers their shell picks. */
export type JobVmsMessage =
  // From the job's code.
  /** Starts the shared host of `role` ahead of its first lease. */
  | { type: "prepare"; role: VmRole }
  | { type: "lease"; lease: number; options: VmOptions }
  /** The job wants the lease no more, for `reason` (e.g. its deadline passed). */
  | { type: "giveUp"; lease: number; reason: unknown }
  | { type: "dispose"; lease: number }
  | { type: "operation"; lease: number; operation: number; method: string; params: object }
  /** Disposes of every VM; releases what they held once they are gone. */
  | { type: "close" }
  // From the job's hosts.
  /** The job has its turn to have hosts (see `JobVmsOutputs.askTurn`). */
  | { type: "turnGranted" }
  /** It can't have one, e.g. its pool closed: a later lease asks again. */
  | { type: "turnFailed"; error: unknown }
  | { type: "hostStarted"; host: number }
  | { type: "hostFailed"; host: number; error: unknown }
  /** The host is gone (also one that didn't start). */
  | { type: "hostTorndown"; host: number }
  | { type: "hostLost"; host: number; reason: string }
  | { type: "leased"; lease: number }
  | { type: "leaseFailed"; lease: number; failure: LeaseFailure }
  | { type: "exited"; lease: number; exit: VmExit }
  /** Requests that failed together (see `SessionOutputs.rejected`). */
  | { type: "rejected"; rejections: Rejection<number>[] }
  // From the shell.
  | { type: "released"; error?: string | undefined }
  /** The lease's host didn't hand out its VM in time. */
  | { type: "timeout"; lease: number };

/** What a job's VMs do. Each call returns at once; one that needs an answer gets it as a message. */
export interface JobVmsOutputs {
  /** Waits for the job's turn to have hosts, answered with `turnGranted` or `turnFailed`. */
  askTurn(): void;
  /**
   * Starts a host for VMs of `role`, answered with `hostStarted` or
   * `hostFailed`, and then `hostTorndown`.
   */
  startHost(host: number, role: VmRole, scope: ProcessScope): void;
  /** Stops a host that is starting; one started is told so (`toHost`). */
  cancelHost(host: number): void;
  toHost(host: number, message: SessionMessage<number>): void;
  handedOut(lease: number): void;
  failed(lease: number, error: unknown): void;
  exited(lease: number, exit: VmExit): void;
  /** The lease settled, and its VM, if it got one, ended. */
  gone(lease: number): void;
  /** Releases what the job's VMs held (tears its hosts down), answered with `released`. */
  release(): void;
  closed(cleanup: Cleanup): void;
  startTimer(lease: number, ms: number): void;
  stopTimer(lease: number): void;
  log(message: string): void;
}

export interface JobVmsOptions {
  runtime: string;
  /** Per role: whether the job's VMs share a host (`job`, the default), or each has its own (`vm`). */
  scopes?: Partial<Record<VmRole, ProcessScope>> | undefined;
  /**
   * How long a host may take to start and hand out a VM before it counts as
   * lost and is killed. Waiting for a host of its own doesn't count.
   */
  leaseTimeoutMs?: number | undefined;
}

/** One lease of the job. */
interface JobLease {
  readonly role: VmRole;
  readonly options: VmOptions;
  /** The host it was given to, once one was. */
  host: number | undefined;
  /** Asked of its host: it has a VM there. */
  requested: boolean;
  outcome: Outcome;
  exit: VmExit | undefined;
  /** It settled, and its VM, if it got one, ended. */
  gone: boolean;
}

interface JobHost {
  readonly role: VmRole;
  readonly scope: ProcessScope;
  /** `queued` until the job has its turn. */
  state: "queued" | "starting" | "started" | "failed";
  /** Why it didn't start. */
  error?: unknown;
  /** Leases waiting for it to start. */
  readonly waiting: number[];
}

type Release = "notReleased" | "releasing" | "released" | "releaseFailed";

/** Why the job stops: a host was lost, or a VM's teardown is unconfirmed. */
type StopReason = { lost: VmRole; detail: string } | { unconfirmed: string };

/**
 * Owns the VMs of one job attempt (or of compiling a grader): leases them,
 * from hosts it starts as it needs them, keeps track of each until it ends,
 * and judges what their ends mean ({@link Cleanup}).
 *
 * The ends it learns of are reports: a VM that ended `host_lost` or
 * `unconfirmed`, a lease that failed because its host was lost, or a host
 * lost with no VM there, is reason enough to stop, and the job stops at
 * once: no VM is leased or handed out again, and the VMs still there are
 * disposed of. But no VM's report proves that what it ran is gone: only
 * releasing (tearing the hosts down) does.
 */
export class JobVms implements Core<JobVmsMessage> {
  readonly #out: JobVmsOutputs;
  readonly #options: JobVmsOptions;
  readonly #leases = new Map<number, JobLease>();
  readonly #hosts = new Map<number, JobHost>();
  #nextHost = 0;
  /** The host each role's VMs share, if they do. */
  readonly #shared = new Map<VmRole, number>();
  /**
   * For a role whose VMs have hosts of their own: the host whose VM runs,
   * until it is torn down, and the leases waiting for it to be.
   */
  readonly #own = new Map<VmRole, { busy: number | undefined; waiting: number[] }>();
  #turn: "none" | "asked" | "granted" = "none";
  /** Why the job stopped, once it did: no VM of it may be used any more. */
  #stopped: Error | undefined;
  /** Hosts lost, by role. */
  readonly #lost: HostLosses = {};
  /** Why a VM's teardown is unconfirmed, for the first of them; and how many. */
  #unconfirmed: { detail: string; count: number } | undefined;
  #closeCalled = false;
  #release: Release = "notReleased";
  #cleanup: Cleanup | undefined;

  constructor(out: JobVmsOutputs, options: JobVmsOptions) {
    this.#out = out;
    this.#options = options;
  }

  /** Why the job stopped, once it did. */
  get stopped(): Error | undefined {
    return this.#stopped;
  }

  get release(): Release {
    return this.#release;
  }

  get cleanup(): Cleanup | undefined {
    return this.#cleanup;
  }

  /** The host the lease was given to, if it was. */
  hostOf(lease: number): number | undefined {
    return this.#leases.get(lease)?.host;
  }

  /** How each lease settled, and how its VM ended, by lease. */
  leases(): { outcome: Outcome; exit: VmExit | undefined; requested: boolean; gone: boolean }[] {
    return [...this.#leases.values()].map(({ outcome, exit, requested, gone }) => ({
      outcome,
      exit,
      requested,
      gone,
    }));
  }

  /** What the job knows of how its VMs ended, and how far closing went (as `job_vms.qnt` has it). */
  snapshot() {
    return {
      stopped: this.#stopped !== undefined,
      lost: Object.keys(this.#lost).length > 0,
      unconfirmed: this.#unconfirmed?.count ?? 0,
      closeCalled: this.#closeCalled,
      release: this.#release,
      cleanup: this.#cleanup?.kind,
      turn: this.#turn,
      /** Each host, and the leases waiting for it to start. */
      hosts: [...this.#hosts.entries()].map(([id, host]) => ({
        id,
        role: host.role,
        scope: host.scope,
        state: host.state,
        waiting: [...host.waiting],
      })),
      /** The host the job's VMs of each role share, if they do. */
      shared: Object.fromEntries(this.#shared) as Partial<Record<VmRole, number>>,
    };
  }

  receive(message: JobVmsMessage): void {
    switch (message.type) {
      case "prepare":
        if (this.#stopped === undefined && !this.#shared.has(message.role)) {
          this.#shared.set(message.role, this.#startHost(message.role, "job"));
        }
        break;
      case "lease":
        this.#lease(message.lease, message.options);
        break;
      case "giveUp":
        this.#giveUp(message.lease, message.reason);
        break;
      case "dispose":
        this.#dispose(message.lease);
        break;
      case "operation": {
        const { host } = this.#leaseOf(message.lease);
        if (host === undefined) throw new Error("an operation on a VM never leased");
        this.#out.toHost(host, { ...message, ref: message.lease });
        break;
      }
      case "close":
        this.#closeCalled = true;
        this.#stop(new Error("the job's VMs are closed"));
        break;
      case "turnGranted":
        this.#turnGranted();
        break;
      case "turnFailed":
        this.#turnFailed(message.error);
        break;
      case "hostStarted":
        this.#hostStarted(message.host);
        break;
      case "hostFailed":
        this.#hostFailed(message.host, message.error);
        break;
      case "hostTorndown":
        this.#hostTorndown(message.host);
        break;
      case "hostLost":
        this.#lose(this.#hostOf(message.host).role, message.reason);
        break;
      case "leased":
        this.#leased(message.lease);
        break;
      case "leaseFailed":
        this.#stopFor(this.#leaseFailed(message.lease, message.failure));
        break;
      case "exited":
        this.#stopFor(this.#exited(message.lease, message.exit));
        break;
      case "rejected": {
        // Each is taken in, then the job stops if one is reason to.
        const reasons = message.rejections.map((rejection) =>
          "failure" in rejection
            ? this.#leaseFailed(rejection.ref, rejection.failure)
            : this.#exited(rejection.ref, rejection.exit),
        );
        for (const reason of reasons) this.#stopFor(reason);
        break;
      }
      case "released":
        this.#released(message.error);
        break;
      case "timeout":
        this.#timeout(message.lease);
        break;
    }
    this.#releaseIfDrained();
  }

  // ---------------------------------------------------------------------
  // Leases

  /**
   * Gives the lease a host: its role's shared one, started on its first
   * lease, or one of its own, once the role's last such host is torn down.
   * Once the job stopped, a lease gets no host; one that exists still
   * creates its VM, which it then disposes of.
   */
  #lease(id: number, options: VmOptions): void {
    const { role } = options;
    const lease: JobLease = {
      role,
      options,
      host: undefined,
      requested: false,
      outcome: "pending",
      exit: undefined,
      gone: false,
    };
    this.#leases.set(id, lease);
    if ((this.#options.scopes?.[role] ?? "job") === "vm") {
      if (this.#stopped !== undefined) {
        this.#giveUp(id, this.#stopped);
        return;
      }
      this.#ownOf(role).waiting.push(id);
      this.#startOwn(role);
      return;
    }
    const shared = this.#shared.get(role);
    if (shared === undefined && this.#stopped !== undefined) {
      this.#giveUp(id, this.#stopped);
      return;
    }
    const host = shared ?? this.#startHost(role, "job");
    this.#shared.set(role, host);
    this.#assign(id, host);
    if (this.#stopped !== undefined) this.#giveUp(id, this.#stopped);
  }

  /**
   * Starts a host of its own for the next lease of `role` waiting for one,
   * once the job has its turn, and the role's last such host is torn down.
   */
  #startOwn(role: VmRole): void {
    const own = this.#ownOf(role);
    if (own.busy !== undefined || own.waiting.length === 0) return;
    if (this.#turn !== "granted") {
      this.#askTurn();
      return;
    }
    const id = own.waiting.shift();
    if (id === undefined) return;
    own.busy = this.#startHost(role, "vm");
    this.#assign(id, own.busy);
  }

  #assign(id: number, host: number): void {
    const lease = this.#leaseOf(id);
    lease.host = host;
    const state = this.#hostOf(host);
    switch (state.state) {
      case "started":
        this.#startTimer(id);
        this.#request(id);
        break;
      case "starting":
        this.#startTimer(id);
        state.waiting.push(id);
        break;
      case "queued":
        // Waiting for the job's turn doesn't count: a busy pool is not a lost host.
        state.waiting.push(id);
        break;
      case "failed":
        this.#fail(id, "failedError", state.error);
        break;
    }
  }

  /** Bounds how long the lease's host takes to start and hand out its VM. */
  #startTimer(id: number): void {
    const { leaseTimeoutMs } = this.#options;
    if (leaseTimeoutMs !== undefined) this.#out.startTimer(id, leaseTimeoutMs);
  }

  /** Asks the lease's host for its VM. */
  #request(id: number): void {
    const lease = this.#leaseOf(id);
    if (lease.host === undefined) return;
    lease.requested = true;
    this.#out.toHost(lease.host, {
      type: "lease",
      ref: id,
      runtime: this.#options.runtime,
      options: lease.options,
    });
  }

  /** The job wants the lease no more: its VM, if it gets one, is disposed of. */
  #giveUp(id: number, reason: unknown): void {
    const lease = this.#leaseOf(id);
    if (lease.outcome !== "pending") return;
    const own = this.#own.get(lease.role);
    const ownWaiting = own?.waiting.indexOf(id) ?? -1;
    if (ownWaiting >= 0) own?.waiting.splice(ownWaiting, 1);
    if (lease.host !== undefined) {
      const host = this.#hostOf(lease.host);
      const waiting = host.waiting.indexOf(id);
      if (waiting >= 0) host.waiting.splice(waiting, 1);
    }
    this.#settle(id, "givenUp");
    this.#out.failed(id, reason);
    if (lease.requested && lease.host !== undefined) {
      this.#out.toHost(lease.host, { type: "giveUp", ref: id });
    }
    this.#dispose(id);
    this.#leaseDone(id);
  }

  #dispose(id: number): void {
    const lease = this.#leaseOf(id);
    if (!lease.requested || lease.exit !== undefined || lease.host === undefined) return;
    this.#out.toHost(lease.host, { type: "dispose", ref: id });
  }

  #leased(id: number): void {
    const lease = this.#leaseOf(id);
    // Given up, or the job stopped, first: it won't be handed out.
    if (lease.outcome !== "pending") return;
    this.#settle(id, "handedOut");
    this.#out.handedOut(id);
    // Its VM may have ended already.
    this.#leaseDone(id);
  }

  /** The lease failed so; why the job stops, if it does. */
  #leaseFailed(id: number, failure: LeaseFailure): StopReason | undefined {
    const lease = this.#leaseOf(id);
    if (lease.outcome !== "pending") return undefined;
    switch (failure.kind) {
      case "givenUp":
        // Only when the job gave it up, which it settled then.
        return undefined;
      case "lost": {
        const losses = { [lease.role]: failure.reason };
        this.#fail(id, "failedLost", new HostLostError(losses));
        return { lost: lease.role, detail: failure.reason };
      }
      case "stopped":
        this.#fail(id, "failedStopped", new Error("its host was stopped"));
        return undefined;
      case "refused":
        this.#fail(id, "failedError", new Error(failure.error));
        return undefined;
    }
  }

  /** The lease failed: its VM, if it got one, won't be handed out, and is disposed of. */
  #fail(id: number, outcome: Outcome, error: unknown): void {
    const lease = this.#leaseOf(id);
    this.#settle(id, outcome);
    this.#out.failed(id, error);
    this.#dispose(id);
    // A host of its own serves only this VM. (If it can't be torn down, the
    // VM, if it got one, ends `unconfirmed`.)
    if (lease.host !== undefined && this.#hostOf(lease.host).scope === "vm") {
      this.#stopHost(lease.host);
    }
    this.#leaseDone(id);
  }

  #settle(id: number, outcome: Outcome): void {
    this.#leaseOf(id).outcome = outcome;
    if (this.#options.leaseTimeoutMs !== undefined) this.#out.stopTimer(id);
  }

  /** The lease's VM ended so; why the job stops, if it does. */
  #exited(id: number, exit: VmExit): StopReason | undefined {
    const lease = this.#leaseOf(id);
    if (lease.exit !== undefined) return undefined;
    lease.exit = exit;
    this.#out.exited(id, exit);
    this.#leaseDone(id);
    if (exit.reason === "host_lost") {
      return { lost: lease.role, detail: exit.detail ?? HOST_EXITED };
    }
    if (exit.reason !== "unconfirmed") return undefined;
    const detail = truncate(`what a VM ran may still run: ${exit.detail ?? "unknown"}`, MAX_TEXT);
    const first = this.#unconfirmed;
    this.#unconfirmed = { detail: first?.detail ?? detail, count: (first?.count ?? 0) + 1 };
    return { unconfirmed: detail };
  }

  #stopFor(reason: StopReason | undefined): void {
    if (reason === undefined) return;
    if ("lost" in reason) this.#lose(reason.lost, reason.detail);
    else this.#stop(new TeardownError(reason.unconfirmed));
  }

  /** Says the lease is gone, once it settled and its VM, if any, ended. */
  #leaseDone(id: number): void {
    const lease = this.#leaseOf(id);
    if (lease.gone || lease.outcome === "pending") return;
    if (lease.requested && lease.exit === undefined) return;
    lease.gone = true;
    this.#out.gone(id);
  }

  #timeout(id: number): void {
    const lease = this.#leaseOf(id);
    if (lease.outcome !== "pending" || lease.host === undefined) return;
    const ms = String(this.#options.leaseTimeoutMs);
    // The same loss, whether the lease reports it or its VMs do.
    const reason = `no VM became available within ${ms} ms`;
    this.#out.log(`killed a ${lease.role} host process: no VM within ${ms} ms`);
    if (this.#hostOf(lease.host).state === "started") {
      this.#out.toHost(lease.host, { type: "kill", reason });
    } else {
      this.#out.cancelHost(lease.host);
    }
    this.#fail(id, "failedLost", new HostLostError({ [lease.role]: reason }));
    this.#lose(lease.role, reason);
  }

  // ---------------------------------------------------------------------
  // Hosts

  /** A new host, started once the job has its turn, which it asks for with its first host. */
  #startHost(role: VmRole, scope: ProcessScope): number {
    const host = this.#nextHost++;
    const granted = this.#turn === "granted";
    this.#hosts.set(host, { role, scope, state: granted ? "starting" : "queued", waiting: [] });
    if (granted) this.#out.startHost(host, role, scope);
    else this.#askTurn();
    return host;
  }

  #askTurn(): void {
    if (this.#turn !== "none") return;
    this.#turn = "asked";
    this.#out.askTurn();
  }

  #turnGranted(): void {
    if (this.#turn !== "asked") return;
    this.#turn = "granted";
    for (const [id, host] of this.#hosts) {
      if (host.state !== "queued") continue;
      host.state = "starting";
      this.#out.startHost(id, host.role, host.scope);
      for (const lease of host.waiting) this.#startTimer(lease);
    }
    for (const role of this.#own.keys()) this.#startOwn(role);
  }

  /**
   * The job can't have its turn: the leases waiting for it fail, the hosts
   * they waited for are forgotten, and a later lease asks again.
   */
  #turnFailed(error: unknown): void {
    if (this.#turn !== "asked") return;
    this.#turn = "none";
    const waiting: number[] = [];
    for (const [id, host] of this.#hosts) {
      if (host.state !== "queued") continue;
      this.#hosts.delete(id);
      if (this.#shared.get(host.role) === id) this.#shared.delete(host.role);
      waiting.push(...host.waiting);
    }
    for (const own of this.#own.values()) waiting.push(...own.waiting.splice(0));
    for (const lease of waiting) {
      this.#leaseOf(lease).host = undefined;
      this.#fail(lease, "failedError", error);
    }
  }

  #hostStarted(id: number): void {
    const host = this.#hostOf(id);
    if (host.state !== "starting") return;
    host.state = "started";
    for (const lease of host.waiting.splice(0)) this.#request(lease);
  }

  /** A host that didn't start fails the leases waiting for it, and any given it after. */
  #hostFailed(id: number, error: unknown): void {
    const host = this.#hostOf(id);
    if (host.state !== "starting") return;
    host.state = "failed";
    host.error = error;
    for (const lease of host.waiting.splice(0)) this.#fail(lease, "failedError", error);
  }

  /** A host of a single VM is torn down: the next such host of its role may start. */
  #hostTorndown(id: number): void {
    const host = this.#hostOf(id);
    const own = this.#own.get(host.role);
    if (host.scope !== "vm" || own?.busy !== id) return;
    own.busy = undefined;
    this.#startOwn(host.role);
  }

  #stopHost(id: number): void {
    const host = this.#hosts.get(id);
    if (host?.state === "started") this.#out.toHost(id, { type: "stop" });
    else if (host?.state === "starting") this.#out.cancelHost(id);
  }

  // ---------------------------------------------------------------------
  // Stopping, and cleaning up

  #lose(role: VmRole, detail: string): void {
    this.#lost[role] ??= detail;
    this.#stop(new HostLostError({ [role]: detail }));
  }

  /**
   * The job stops, once: every lease still going is given up, then every
   * VM is disposed of.
   */
  #stop(reason: Error): void {
    if (this.#stopped !== undefined) return;
    this.#stopped = reason;
    for (const [id, lease] of this.#leases) {
      if (lease.outcome === "pending") this.#giveUp(id, reason);
    }
    for (const id of this.#leases.keys()) this.#dispose(id);
  }

  /** Every lease settled, and every VM ended. */
  #drained(): boolean {
    for (const lease of this.#leases.values()) if (!lease.gone) return false;
    return true;
  }

  /** Once closing and drained, releases what the VMs held, whatever happened to them. */
  #releaseIfDrained(): void {
    if (!this.#closeCalled || this.#release !== "notReleased" || !this.#drained()) return;
    this.#release = "releasing";
    this.#out.release();
  }

  #released(error: string | undefined): void {
    if (this.#release !== "releasing") return;
    this.#release = error === undefined ? "released" : "releaseFailed";
    const failures: string[] = [];
    if (this.#unconfirmed !== undefined) {
      const { detail, count } = this.#unconfirmed;
      failures.push(count === 1 ? detail : `${detail} (and ${String(count - 1)} more)`);
    }
    if (error !== undefined) {
      failures.push(`what the job's VMs held couldn't be released: ${error}`);
    }
    this.#cleanup =
      failures.length > 0
        ? { kind: "failed", detail: failures.join("; ") }
        : Object.keys(this.#lost).length > 0
          ? { kind: "lost", losses: { ...this.#lost } }
          : { kind: "clean" };
    this.#out.closed(this.#cleanup);
  }

  // ---------------------------------------------------------------------

  #leaseOf(id: number): JobLease {
    const lease = this.#leases.get(id);
    if (lease === undefined) throw new Error(`no lease ${String(id)}`);
    return lease;
  }

  #hostOf(id: number): JobHost {
    const host = this.#hosts.get(id);
    if (host === undefined) throw new Error(`no host ${String(id)}`);
    return host;
  }

  #ownOf(role: VmRole): { busy: number | undefined; waiting: number[] } {
    let own = this.#own.get(role);
    if (own === undefined) {
      own = { busy: undefined, waiting: [] };
      this.#own.set(role, own);
    }
    return own;
  }
}
