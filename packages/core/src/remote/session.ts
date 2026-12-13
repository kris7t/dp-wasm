/**
 * The coordinator's side of one host (a host process, or a host served in
 * this process): a core (see `mailbox.ts`) that decides everything about
 * it. Its shell (`Leases`, and `HostProcess` for a process) does
 * the I/O and passes on what happens as messages.
 */
import { MAX_TEXT } from "../bounds.ts";
import { truncate } from "../deadline.ts";
import type { Core } from "../mailbox.ts";
import { RpcMessage } from "../rpc.ts";
import { HOST_EXITED, hostName, type VmExit, type VmOptions, type VmRole } from "../vm.ts";
import { ExitedEvent, GraderRequestParams, VmRef } from "./wire.ts";

/**
 * Why the host is ending, as this end decided it before closing the
 * channel: the host was lost, or is being stopped on purpose. The first
 * decided stands.
 */
export type Ending = { lost: string } | { stopped: true };

/** Why a lease failed. */
export type LeaseFailure =
  | { kind: "givenUp" }
  /** Its host was lost (`HostLostError`). */
  | { kind: "lost"; reason: string }
  /** Its host was stopped on purpose. */
  | { kind: "stopped" }
  /** The host refused it. */
  | { kind: "refused"; error: string };

/** How a lease stands: waiting for the host's answer, handed out, or failed. */
export type LeaseState = "pending" | "handedOut" | LeaseFailure["kind"];

/** How an operation on a VM ended; its result is the shell's to parse. */
export type OperationResult =
  | { ok: true; result: unknown }
  /** The host's error. */
  | { ok: false; error: string }
  /** The VM ended, or was being disposed of, first. */
  | { ok: false; exit: VmExit };

/**
 * What a request that failed meant for its VM: its lease failed, or (for a
 * `dispose`) the VM ended.
 */
export type Rejection<R> = { ref: R; failure: LeaseFailure } | { ref: R; exit: VmExit };

/** A timer of the session: the heartbeat's, its ping's, or a disposed VM's (by id). */
export type SessionTimer = "heartbeat" | "ping" | `stop ${string}`;

/** How tearing a host down ended (see `HostProcess`). */
export type Teardown = { complete: true } | { complete: false; reason: string };

/**
 * What a session is told. A VM is named by its `ref`, which its lease gives
 * (the session picks its id on the wire).
 */
export type SessionMessage<R> =
  // From the session's owner.
  | { type: "lease"; ref: R; runtime: string; options: VmOptions }
  /** The lease's owner wants it no more. (It disposes of the VM itself.) */
  | { type: "giveUp"; ref: R }
  | { type: "dispose"; ref: R }
  | { type: "operation"; ref: R; operation: number; method: string; params: object }
  /** The coordinator's answer to the host's request `id` (see `SessionOutputs.request`). */
  | {
      type: "answer";
      id: number;
      reply: { ok: true; result: unknown } | { ok: false; error: string };
    }
  /** Closes the channel, nothing decided about the host. */
  | { type: "close" }
  // About the host.
  /** It is stopped on purpose (e.g. after its job). */
  | { type: "stop" }
  /** It is lost: killed for `reason` (a bound ran out, or it misbehaved). */
  | { type: "kill"; reason: string }
  /** Its process exited. */
  | { type: "exited" }
  | { type: "torndown"; teardown: Teardown }
  // From the channel.
  | { type: "received"; message: unknown }
  /** The channel is closed, and what was sent before was delivered. */
  | { type: "ended" }
  | { type: "timeout"; timer: SessionTimer }
  /** The handlers of requests that failed run (see `#reject`). */
  | { type: "settle" };

/**
 * What a session does. Each call returns at once; one that needs an
 * answer gets it as a message.
 */
export interface SessionOutputs<R> {
  /** Sends `message` on the channel; false if it couldn't, its channel being closed. */
  send(message: RpcMessage): boolean;
  /** Closes the channel: what was sent is still delivered. */
  close(): void;
  /** Tears the host down (kills its process); answered with `torndown`. */
  tearDown(): void;
  leased(ref: R): void;
  leaseFailed(ref: R, failure: LeaseFailure): void;
  exited(ref: R, exit: VmExit): void;
  /**
   * The requests that failed together, as the channel closed: what each
   * meant, in the order they were sent, told at once so that the owner
   * learns of all of them before it acts on any.
   */
  rejected(rejections: Rejection<R>[]): void;
  /** The host was lost, VMs or not; said once. */
  lost(reason: string): void;
  operationDone(operation: number, result: OperationResult): void;
  /** The host requests something of `ref`'s grader (if it names a VM of this session); answered with `answer`. */
  request(id: number, ref: R | undefined, request: unknown): void;
  /** Starts `timer`, or restarts it, to time out in `ms`. */
  startTimer(timer: SessionTimer, ms: number): void;
  stopTimer(timer: SessionTimer): void;
  log(message: string): void;
  /**
   * Posts `message` to this session once what the current message causes
   * has run, also in the session's owner.
   */
  later(message: SessionMessage<R>): void;
}

export interface SessionOptions {
  /** The role of the VMs the host runs, as its loss is reported. */
  role: VmRole;
  /**
   * Grader requests the host may have outstanding at once; one more is a
   * breach of the protocol. With 0, any request is.
   */
  graderRequests: number;
  /** Pings the host this often, and kills it if a ping isn't answered as soon. */
  heartbeatMs?: number | undefined;
  /** Kills the host if a disposed VM doesn't end within this. */
  vmStopMs?: number | undefined;
  /**
   * The host runs one VM: it is stopped once the VM ends, which is reported
   * once the host is torn down, and as `unconfirmed` if that can't be
   * confirmed: not on the host's word.
   */
  singleVm?: boolean | undefined;
}

/** A VM of the session, from its lease on. */
interface SessionVm<R> {
  readonly ref: R;
  lease: LeaseState;
  /** How it ended, as reported or decided. */
  exit: VmExit | undefined;
  disposing: boolean;
}

/** A request this end sent, waiting for its reply. */
type Pending =
  | { kind: "lease" | "dispose"; vmId: number }
  | { kind: "operation"; vmId: number; operation: number }
  | { kind: "ping" };

/**
 * The coordinator's side of one host: the VMs it runs for the
 * coordinator, the requests waiting for its replies, and how it ends.
 *
 * This end picks each VM's id before it asks for its lease, so whatever the
 * host reports of a VM is about one it was asked for, or a breach of the
 * protocol. A VM ends with what the host reports of it, or as the channel
 * did once it closes: `disposed` if the host was stopped on purpose (its
 * closing then tells nothing new: that it is gone is for whoever tears it
 * down to confirm), else as lost with it.
 */
export class HostSession<R> implements Core<SessionMessage<R>> {
  readonly #out: SessionOutputs<R>;
  readonly #options: SessionOptions;
  readonly #vms = new Map<number, SessionVm<R>>();
  readonly #ids = new Map<R, number>();
  #nextId = 0;
  readonly #pending = new Map<number, Pending>();
  /** Requests that failed, whose handlers run on `settle`, in the order they were sent. */
  readonly #rejected: Pending[] = [];
  #nextRequest = 0;
  /** Grader requests of the host being answered. */
  #requests = 0;
  #ending: Ending | undefined;
  #lostReported = false;
  /** This end closed the channel. */
  #closed = false;
  /** Requests fail at once: the channel is closing. */
  #peerClosed = false;
  /** The channel is closed. */
  #ended = false;
  #torndown: Teardown | undefined;

  constructor(out: SessionOutputs<R>, options: SessionOptions) {
    this.#out = out;
    this.#options = options;
    if (options.heartbeatMs !== undefined) out.startTimer("heartbeat", options.heartbeatMs);
  }

  /** Whether requests fail at once. */
  get peerClosed(): boolean {
    return this.#peerClosed;
  }

  get ending(): Ending | undefined {
    return this.#ending;
  }

  /** How a VM still there ends once the channel closes (see the class). */
  get closedExit(): VmExit {
    return this.#ending !== undefined && "stopped" in this.#ending
      ? { reason: "disposed", detail: "its host was stopped" }
      : { reason: "host_lost", detail: this.#lostReason() };
  }

  /** How the lease of each VM stands, and how it ended, by id. */
  vms(): { ref: R; lease: LeaseState; exit: VmExit | undefined; disposing: boolean }[] {
    return [...this.#vms.values()].map(({ ref, lease, exit, disposing }) => ({
      ref,
      lease,
      exit,
      disposing,
    }));
  }

  /** Each lease's VM id, the requests waiting for replies, and those failed, and how far the channel closed (as `host_session.qnt` has it). */
  snapshot() {
    const request = (pending: Pending) =>
      pending.kind === "ping" ? { kind: "ping" } : { kind: pending.kind, vmId: pending.vmId };
    return {
      ids: new Map(this.#ids),
      nextId: this.#nextId,
      pending: [...this.#pending.values()].map(request),
      rejected: this.#rejected.map(request),
      ending: this.#ending,
      lostReported: this.#lostReported,
      closed: this.#closed,
      peerClosed: this.#peerClosed,
      ended: this.#ended,
    };
  }

  receive(message: SessionMessage<R>): void {
    switch (message.type) {
      case "lease":
        this.#lease(message.ref, message.runtime, message.options);
        break;
      case "giveUp": {
        const vm = this.#vmOf(message.ref);
        if (vm?.lease === "pending") this.#failLease(vm, { kind: "givenUp" });
        break;
      }
      case "dispose":
        this.#dispose(message.ref);
        break;
      case "operation":
        this.#operation(message.ref, message.operation, message.method, message.params);
        break;
      case "answer": {
        this.#requests--;
        const { id, reply } = message;
        if (this.#peerClosed) break;
        this.#send(
          reply.ok
            ? { t: "res", id, ok: true, result: reply.result }
            : { t: "res", id, ok: false, error: truncate(reply.error, MAX_TEXT) },
        );
        break;
      }
      case "close":
        this.#closePeer();
        break;
      case "stop":
        this.#end({ stopped: true });
        break;
      case "kill":
        this.#end({ lost: message.reason });
        break;
      case "exited":
        this.#end({ lost: HOST_EXITED });
        break;
      case "torndown":
        this.#torndown = message.teardown;
        this.#reportSingleVm();
        break;
      case "received":
        this.#receive(message.message);
        break;
      case "ended":
        this.#channelEnded();
        break;
      case "timeout":
        this.#timeout(message.timer);
        break;
      case "settle":
        this.#settle();
        break;
    }
  }

  // ---------------------------------------------------------------------
  // The owner's requests

  /** Creates the VM (ended already if the channel is closing), and asks for it. */
  #lease(ref: R, runtime: string, options: VmOptions): void {
    const vmId = this.#nextId++;
    this.#vms.set(vmId, { ref, lease: "pending", exit: undefined, disposing: false });
    this.#ids.set(ref, vmId);
    if (this.#peerClosed) this.#markExited(vmId, this.closedExit);
    this.#request({ kind: "lease", vmId }, "lease", { vmId, runtime, options });
  }

  /**
   * Asks the host to dispose of the VM, which reports its exit, with its
   * output, before it confirms that nothing of it is left. A VM that doesn't
   * end in time has its host killed: its exit is bounded here, where it is
   * trusted, not by the host.
   */
  #dispose(ref: R): void {
    const vmId = this.#ids.get(ref);
    const vm = vmId === undefined ? undefined : this.#vms.get(vmId);
    if (vmId === undefined || vm === undefined) return;
    if (vm.exit !== undefined || vm.disposing) return;
    vm.disposing = true;
    if (this.#options.vmStopMs !== undefined) {
      this.#out.startTimer(`stop ${String(vmId)}`, this.#options.vmStopMs);
    }
    this.#request({ kind: "dispose", vmId }, "dispose", { vmId });
  }

  #operation(ref: R, operation: number, method: string, params: object): void {
    const vmId = this.#ids.get(ref);
    const vm = vmId === undefined ? undefined : this.#vms.get(vmId);
    if (vmId === undefined || vm === undefined) return;
    const stopped = currentExit(vm);
    if (stopped !== undefined) {
      this.#out.operationDone(operation, { ok: false, exit: stopped });
      return;
    }
    this.#request({ kind: "operation", vmId, operation }, method, { vmId, ...params });
  }

  // ---------------------------------------------------------------------
  // How the host ends

  /**
   * Records why the host ends, unless that was decided before; reports it
   * lost if it was, then closes the channel and tears the host down.
   */
  #end(ending: Ending): void {
    this.#ending ??= ending;
    this.#reportLost();
    this.#close();
    this.#stopHeartbeat();
    this.#out.tearDown();
  }

  /**
   * The host broke the protocol: it is lost, and the channel closes at
   * once; requests waiting for a reply fail (after the loss is reported).
   */
  #breach(reason: string): void {
    this.#end({ lost: reason });
    this.#stopPeer();
  }

  #reportLost(): void {
    if (this.#lostReported || this.#ending === undefined || !("lost" in this.#ending)) return;
    this.#lostReported = true;
    this.#out.lost(this.#ending.lost);
  }

  #lostReason(): string {
    return this.#ending !== undefined && "lost" in this.#ending ? this.#ending.lost : HOST_EXITED;
  }

  /**
   * The channel is closed: unless this end decided why before, the host is
   * lost; every VM still there ends as the channel did.
   */
  #channelEnded(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#closed = true;
    this.#ending ??= { lost: HOST_EXITED };
    const exit = this.closedExit;
    for (const [vmId, vm] of this.#vms) {
      if (vm.exit === undefined) this.#markExited(vmId, exit);
    }
    this.#reportLost();
    this.#stopPeer();
    this.#stopHeartbeat();
    this.#out.tearDown();
  }

  // ---------------------------------------------------------------------
  // The channel

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#out.close();
  }

  /** Closes the channel, and fails the requests waiting. */
  #closePeer(): void {
    this.#stopPeer();
    this.#close();
  }

  #stopPeer(): void {
    if (this.#peerClosed) return;
    this.#peerClosed = true;
    for (const pending of this.#pending.values()) this.#reject(pending);
    this.#pending.clear();
  }

  /**
   * Sends a request, which fails at once if the channel is closing; sending
   * on a closed channel closes it for good.
   */
  #request(pending: Pending, method: string, params: unknown): void {
    if (this.#peerClosed) {
      this.#reject(pending);
      return;
    }
    const id = this.#nextRequest++;
    this.#pending.set(id, pending);
    this.#send({ t: "req", id, method, params });
  }

  #send(message: RpcMessage): void {
    if (!this.#out.send(message)) this.#closePeer();
  }

  /**
   * A request failed: its handler runs on `settle`, once what failed it,
   * e.g. the host's loss, has been told to the session's owner.
   */
  #reject(pending: Pending): void {
    if (this.#rejected.length === 0) this.#out.later({ type: "settle" });
    this.#rejected.push(pending);
  }

  #settle(): void {
    const rejections: Rejection<R>[] = [];
    for (const pending of this.#rejected.splice(0)) {
      if (pending.kind === "ping") {
        this.#out.stopTimer("ping");
        continue;
      }
      const vm = this.#vms.get(pending.vmId);
      if (vm === undefined) continue;
      switch (pending.kind) {
        case "lease":
          if (vm.lease === "pending") {
            const failure: LeaseFailure =
              this.closedExit.reason === "host_lost"
                ? { kind: "lost", reason: this.#lostReason() }
                : { kind: "stopped" };
            vm.lease = failure.kind;
            rejections.push({ ref: vm.ref, failure });
          }
          break;
        case "dispose": {
          const exit = this.closedExit;
          if (this.#markExited(pending.vmId, exit, false)) rejections.push({ ref: vm.ref, exit });
          break;
        }
        case "operation":
          this.#out.operationDone(pending.operation, {
            ok: false,
            exit: currentExit(vm) ?? this.closedExit,
          });
          break;
      }
    }
    if (rejections.length > 0) this.#out.rejected(rejections);
  }

  #receive(raw: unknown): void {
    if (this.#closed) return;
    const parsed = RpcMessage.safeParse(raw);
    if (!parsed.success) return; // Ignored: what waits for a reply is bounded.
    const message = parsed.data;
    switch (message.t) {
      case "req":
        this.#hostRequest(message.id, message.method, message.params);
        break;
      case "res": {
        const pending = this.#pending.get(message.id);
        if (pending === undefined) break;
        this.#pending.delete(message.id);
        this.#reply(
          pending,
          message.ok ? { ok: true, result: message.result } : { ok: false, error: message.error },
        );
        break;
      }
      case "evt":
        if (message.name === "exited") this.#exitedEvent(message.params);
        break;
    }
  }

  /** The reply to `pending` arrived. */
  #reply(
    pending: Pending,
    reply: { ok: true; result: unknown } | { ok: false; error: string },
  ): void {
    if (pending.kind === "ping") {
      this.#out.stopTimer("ping");
      return;
    }
    const vm = this.#vms.get(pending.vmId);
    if (vm === undefined) return;
    switch (pending.kind) {
      case "lease":
        if (vm.lease !== "pending") break;
        if (reply.ok) {
          vm.lease = "handedOut";
          this.#out.leased(vm.ref);
        } else {
          this.#failLease(vm, { kind: "refused", error: reply.error });
        }
        break;
      case "dispose":
        this.#markExited(
          pending.vmId,
          reply.ok
            ? { reason: "disposed" }
            : { reason: "unconfirmed", detail: `its host didn't dispose of it: ${reply.error}` },
        );
        break;
      case "operation": {
        // A failure of a VM that ended, or is being disposed of, is that.
        const exit = reply.ok ? undefined : currentExit(vm);
        this.#out.operationDone(
          pending.operation,
          exit === undefined ? reply : { ok: false, exit },
        );
        break;
      }
    }
  }

  /** The host reports how a VM ended. */
  #exitedEvent(params: unknown): void {
    const event = ExitedEvent.safeParse(params);
    if (event.success) {
      const { vmId, exit } = event.data;
      const vm = this.#vms.get(vmId);
      if (vm !== undefined) this.#markExited(vmId, exit);
      // One that ended already may be reported again; one never leased can't be.
      else if (vmId >= this.#nextId) this.#breach("reported a VM it wasn't asked for");
      return;
    }
    // A report this end can't read tells only that the VM ended somehow:
    // whatever it ran may still run.
    const vmId = VmRef.safeParse(params).data?.vmId;
    if (vmId !== undefined && this.#vms.has(vmId)) {
      this.#markExited(vmId, {
        reason: "unconfirmed",
        detail: "its host's report of its end was invalid",
      });
    }
    this.#breach("sent an invalid report of a VM's end");
  }

  /**
   * A request from the host: only a grader host may make them, as many at
   * once as it may; anything else breaks the protocol, and would let it
   * make this end queue replies without bound.
   */
  #hostRequest(id: number, method: string, params: unknown): void {
    const max = this.#options.graderRequests;
    if (method !== "graderRequest" || max === 0) {
      this.#violation("request for an unknown method");
      return;
    }
    if (this.#requests >= max) {
      this.#violation(`more than ${String(max)} requests at once`);
      return;
    }
    this.#requests++;
    const parsed = GraderRequestParams.safeParse(params);
    if (!parsed.success) {
      this.receive({ type: "answer", id, reply: { ok: false, error: String(parsed.error) } });
      return;
    }
    const { vmId, request } = parsed.data;
    this.#out.request(id, this.#vms.get(vmId)?.ref, request);
  }

  #violation(reason: string): void {
    this.#out.log(`killed a ${this.#options.role} host process: ${reason}`);
    this.#breach(`killed: ${reason}`);
  }

  // ---------------------------------------------------------------------
  // VMs

  #vmOf(ref: R): SessionVm<R> | undefined {
    const vmId = this.#ids.get(ref);
    return vmId === undefined ? undefined : this.#vms.get(vmId);
  }

  #failLease(vm: SessionVm<R>, failure: LeaseFailure): void {
    vm.lease = failure.kind;
    this.#out.leaseFailed(vm.ref, failure);
  }

  /**
   * The VM ended so, unless it ended before; reported at once unless `report`
   * is false (when the caller reports it), or it is a host's single VM.
   * Whether it ended now, and is to be reported.
   */
  #markExited(vmId: number, exit: VmExit, report = true): boolean {
    const vm = this.#vms.get(vmId);
    if (vm === undefined || vm.exit !== undefined) return false;
    vm.exit = exit;
    if (vm.disposing && this.#options.vmStopMs !== undefined) {
      this.#out.stopTimer(`stop ${String(vmId)}`);
    }
    if (!this.#options.singleVm) {
      if (report) this.#out.exited(vm.ref, exit);
      return true;
    }
    // What the host reports is not enough: the coordinator tears it down.
    this.#end({ stopped: true });
    this.#reportSingleVm();
    return false;
  }

  /** The end of a host's single VM, once the host is torn down. */
  #reportSingleVm(): void {
    const teardown = this.#torndown;
    if (!this.#options.singleVm || teardown === undefined) return;
    for (const vm of this.#vms.values()) {
      const { exit } = vm;
      if (exit === undefined) continue;
      this.#out.exited(
        vm.ref,
        teardown.complete
          ? exit
          : {
              ...exit,
              reason: "unconfirmed",
              detail: `the ${hostName(this.#options.role)} host process may still run: ${teardown.reason}`,
            },
      );
    }
  }

  // ---------------------------------------------------------------------
  // Timers

  #timeout(timer: SessionTimer): void {
    const { heartbeatMs, vmStopMs } = this.#options;
    if (timer === "heartbeat") {
      if (this.#ending !== undefined || heartbeatMs === undefined) return;
      // The main thread of a host process never runs VM code, so it should
      // always answer; if it doesn't, the host is killed.
      this.#out.startTimer("heartbeat", heartbeatMs);
      if (this.#pinging()) return;
      this.#out.startTimer("ping", heartbeatMs);
      this.#request({ kind: "ping" }, "ping", null);
    } else if (timer === "ping") {
      this.#end({ lost: "stopped answering" });
    } else {
      const reason = `a VM didn't stop within ${String(vmStopMs)} ms`;
      this.#out.log(`killed a ${this.#options.role} host process: ${reason}`);
      this.#end({ lost: `killed: ${reason}` });
    }
  }

  #pinging(): boolean {
    for (const pending of this.#pending.values()) if (pending.kind === "ping") return true;
    return false;
  }

  #stopHeartbeat(): void {
    if (this.#options.heartbeatMs === undefined) return;
    this.#out.stopTimer("heartbeat");
    this.#out.stopTimer("ping");
  }
}

/** How a VM stands for an operation: ended, or being disposed of. */
function currentExit(vm: SessionVm<unknown>): VmExit | undefined {
  return vm.exit ?? (vm.disposing ? { reason: "disposed" } : undefined);
}
