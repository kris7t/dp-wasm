/**
 * A host's side of its channel to the coordinator: a core (see
 * `mailbox.ts`) that decides what becomes of each VM the coordinator asks
 * for. Its shell (`serveHost`) boots the VMs with runtime adapters, runs
 * their operations, and passes on what happens as messages.
 */
import { MAX_TEXT } from "../bounds.ts";
import { truncate } from "../deadline.ts";
import type { Core } from "../mailbox.ts";
import { RpcMessage } from "../rpc.ts";
import type { VmExit, VmOptions } from "../vm.ts";
import { LeaseParams, VmParams, VmRef } from "./wire.ts";

/** A reply to a request: its result, or an error. */
export type Reply = { ok: true; result: unknown } | { ok: false; error: string };

/** What a host server is told. VMs are named by the ids the coordinator picked. */
export type ServerMessage =
  // From the channel.
  | { type: "received"; message: unknown }
  /** The channel is closed. */
  | { type: "ended" }
  // From the VMs.
  /** The VM of a lease exists (its runtime adapter created it). */
  | { type: "created"; vmId: number }
  /** It booted: its lease resolves. */
  | { type: "booted"; vmId: number }
  /** Its lease rejected: no VM could be booted. */
  | { type: "bootFailed"; vmId: number; error: string }
  | { type: "exited"; vmId: number; exit: VmExit }
  /** The result of an operation the server asked for (`ServerOutputs.operate`). */
  | { type: "answer"; id: number; reply: Reply }
  /** A request of a VM's grader to the coordinator; answered with `ServerOutputs.replied`. */
  | { type: "request"; request: number; method: string; params: unknown };

/** What a host server does. Each call returns at once. */
export interface ServerOutputs {
  /** Sends `message` on the channel; false if it couldn't, its channel being closed. */
  send(message: RpcMessage): boolean;
  /** Closes the channel: what was sent is still delivered. */
  close(): void;
  /** Boots a VM; answered with `created`, then `booted` or `bootFailed`, and `exited`. */
  boot(vmId: number, runtime: string, options: VmOptions): void;
  /** Gives up a boot: a VM it creates is disposed of (by the server). */
  abortBoot(vmId: number): void;
  disposeVm(vmId: number): void;
  /** Runs the operation `method` of the coordinator's request `id`; answered with `answer`. */
  operate(id: number, vmId: number, method: string, params: unknown): void;
  /** The coordinator's reply to a grader request. */
  replied(request: number, reply: Reply): void;
  /** The channel closed: every lease is given up, every VM disposed of. */
  closed(): void;
}

/** A VM the coordinator asked for, from its lease until it ended and that was reported. */
interface Served {
  /** The coordinator's request for its lease. */
  readonly lease: number;
  phase: "pending" | "resolved" | "rejected";
  /** Why its lease rejected. */
  error?: string;
  vm: "none" | "booting" | "running" | "stopping" | "ended";
  /** Given up: by a `dispose`, or the channel closing. */
  aborted: boolean;
  /** `dispose` requests waiting for it to be done. */
  readonly disposals: number[];
  /** Done: its lease settled, and its VM, if any, ended and was reported. */
  removed: boolean;
}

/** Requests the server answers itself; others run on a VM. */
const OPERATIONS = new Set(["compile", "load", "call", "compileGrader", "runGrader", "recycle"]);

/**
 * Serves the coordinator, as the owner of the VMs it boots for it: each
 * from the moment it exists, under the id the coordinator picked for it,
 * until it ended and that was reported. Whatever ends one, the report comes
 * before any reply that depends on it: to disposing of it, or to its lease
 * failing. When the channel closes, every lease is given up and every VM
 * disposed of. If a VM's teardown can't be confirmed here, this end can't
 * tell what may still run in it: it closes the channel, so that the
 * coordinator, which tears this host down, counts it as lost.
 */
export class HostServer implements Core<ServerMessage> {
  readonly #out: ServerOutputs;
  readonly #served = new Map<number, Served>();
  #lastId = -1;
  /** Grader requests sent to the coordinator, by request id: the shell's numbers for them. */
  readonly #pending = new Map<number, number>();
  #nextRequest = 0;
  /** The channel is closing: nothing more is sent or served. */
  #closed = false;

  constructor(out: ServerOutputs) {
    this.#out = out;
  }

  receive(message: ServerMessage): void {
    switch (message.type) {
      case "received":
        this.#receive(message.message);
        break;
      case "ended":
        this.#ended();
        break;
      case "created":
        this.#created(message.vmId);
        break;
      case "booted":
        this.#booted(message.vmId);
        break;
      case "bootFailed":
        this.#bootFailed(message.vmId, message.error);
        break;
      case "exited":
        this.#exited(message.vmId, message.exit);
        break;
      case "answer":
        this.#reply(message.id, message.reply);
        break;
      case "request":
        this.#request(message.request, message.method, message.params);
        break;
    }
  }

  #receive(raw: unknown): void {
    if (this.#closed) return;
    const parsed = RpcMessage.safeParse(raw);
    if (!parsed.success) return; // Ignored, as from any other end.
    const message = parsed.data;
    switch (message.t) {
      case "req":
        this.#serve(message.id, message.method, message.params);
        break;
      case "res": {
        const request = this.#pending.get(message.id);
        if (request === undefined) break;
        this.#pending.delete(message.id);
        this.#out.replied(
          request,
          message.ok ? { ok: true, result: message.result } : { ok: false, error: message.error },
        );
        break;
      }
      case "evt":
        break;
    }
  }

  #serve(id: number, method: string, params: unknown): void {
    switch (method) {
      case "lease": {
        const parsed = LeaseParams.safeParse(params);
        if (parsed.success) this.#lease(id, parsed.data.vmId, parsed.data);
        else this.#reply(id, { ok: false, error: String(parsed.error) });
        break;
      }
      case "dispose": {
        const parsed = VmParams.safeParse(params);
        if (parsed.success) this.#dispose(id, parsed.data.vmId);
        else this.#reply(id, { ok: false, error: String(parsed.error) });
        break;
      }
      case "ping":
        this.#reply(id, { ok: true, result: "pong" });
        break;
      default: {
        if (!OPERATIONS.has(method)) {
          // The coordinator is trusted: a request it can't make is a bug, not an attack.
          this.#reply(id, { ok: false, error: `Error: no such method: ${method}` });
          break;
        }
        const vmId = VmRef.safeParse(params).data?.vmId;
        const served = vmId === undefined ? undefined : this.#served.get(vmId);
        if (vmId === undefined || served === undefined || served.vm === "none") {
          this.#reply(id, { ok: false, error: `Error: no such VM: ${String(vmId)}` });
        } else {
          this.#out.operate(id, vmId, method, params);
        }
      }
    }
  }

  // ---------------------------------------------------------------------
  // Leases

  #lease(id: number, vmId: number, { runtime, options }: { runtime: string; options: VmOptions }) {
    if (vmId <= this.#lastId) {
      this.#reply(id, { ok: false, error: "Error: a VM id may be used once" });
      return;
    }
    this.#lastId = vmId;
    this.#served.set(vmId, {
      lease: id,
      phase: "pending",
      vm: "none",
      aborted: false,
      disposals: [],
      removed: false,
    });
    this.#out.boot(vmId, runtime, options);
  }

  /** Disposes of the VM, also one still booting; replies once its exit is reported. */
  #dispose(id: number, vmId: number): void {
    // Asked for after its lease, always: anything else can't be confirmed.
    if (vmId > this.#lastId) {
      this.#reply(id, { ok: false, error: `Error: VM ${String(vmId)} wasn't leased` });
      return;
    }
    const served = this.#served.get(vmId);
    if (served === undefined || served.removed) {
      this.#reply(id, { ok: true, result: null });
      return;
    }
    served.disposals.push(id);
    this.#giveUp(vmId, served);
  }

  #giveUp(vmId: number, served: Served): void {
    if (!served.aborted) {
      served.aborted = true;
      if (served.phase === "pending") this.#out.abortBoot(vmId);
    }
    this.#stop(vmId, served);
  }

  /** The adapter created the VM, which the server owns from then on. */
  #created(vmId: number): void {
    const served = this.#served.get(vmId);
    if (served?.vm !== "none") return;
    served.vm = "booting";
    // Given up, or its lease settled, already: it won't be handed out.
    if (served.aborted || served.phase !== "pending") this.#stop(vmId, served);
  }

  #booted(vmId: number): void {
    const served = this.#served.get(vmId);
    if (served?.phase !== "pending") return;
    served.phase = "resolved";
    if (served.vm === "booting") served.vm = "running";
    this.#reply(served.lease, { ok: true, result: null });
    this.#settle(served);
  }

  /** The lease rejected: its VM, if any, is disposed of, and the failure replied once it ended. */
  #bootFailed(vmId: number, error: string): void {
    const served = this.#served.get(vmId);
    if (served?.phase !== "pending") return;
    served.phase = "rejected";
    served.error = error;
    this.#stop(vmId, served);
    this.#settle(served);
  }

  #exited(vmId: number, exit: VmExit): void {
    const served = this.#served.get(vmId);
    if (served === undefined) return;
    served.vm = "ended";
    // Cut to fit: a report the coordinator can't read would be lost.
    const reported =
      exit.detail === undefined ? exit : { ...exit, detail: truncate(exit.detail, MAX_TEXT) };
    this.#emit("exited", { vmId, exit: reported });
    // Closing still delivers the report (see `Channel.close`).
    if (exit.reason === "unconfirmed") this.#close();
    this.#settle(served);
  }

  #stop(vmId: number, served: Served): void {
    if (served.vm !== "booting" && served.vm !== "running") return;
    served.vm = "stopping";
    this.#out.disposeVm(vmId);
  }

  /**
   * Once its lease settled and its VM, if any, ended and was reported, a VM
   * is done: the replies waiting for that go out, its disposals first (they
   * waited first).
   */
  #settle(served: Served): void {
    if (served.removed || served.phase === "pending") return;
    if (served.vm !== "none" && served.vm !== "ended") return;
    served.removed = true;
    for (const id of served.disposals.splice(0)) this.#reply(id, { ok: true, result: null });
    if (served.phase === "rejected") {
      this.#reply(served.lease, { ok: false, error: served.error ?? "no VM" });
    }
  }

  // ---------------------------------------------------------------------
  // The channel

  #reply(id: number, reply: Reply): void {
    if (this.#closed) return;
    this.#send(
      reply.ok
        ? { t: "res", id, ok: true, result: reply.result }
        : // An error may quote the request, e.g. a validation error.
          { t: "res", id, ok: false, error: truncate(reply.error, MAX_TEXT) },
    );
  }

  #emit(name: string, params: unknown): void {
    if (!this.#closed) this.#send({ t: "evt", name, params });
  }

  #request(request: number, method: string, params: unknown): void {
    if (this.#closed) {
      this.#out.replied(request, { ok: false, error: "channel closed" });
      return;
    }
    const id = this.#nextRequest++;
    this.#pending.set(id, request);
    this.#send({ t: "req", id, method, params });
  }

  #send(message: RpcMessage): void {
    if (!this.#out.send(message)) this.#close();
  }

  /** Closes the channel: what was sent is still delivered, and nothing more is. */
  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const request of this.#pending.values()) {
      this.#out.replied(request, { ok: false, error: "channel closed" });
    }
    this.#pending.clear();
    this.#out.close();
  }

  /** The channel closed: every lease is given up, every VM disposed of. */
  #ended(): void {
    this.#close();
    for (const [vmId, served] of this.#served) {
      if (!served.removed) this.#giveUp(vmId, served);
    }
    this.#out.closed();
  }
}
