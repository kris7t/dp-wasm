/**
 * Serving a {@link VmProvider} over an {@link RpcPeer}, e.g. from a sandbox
 * host process.
 */
import {
  type GraderHost,
  type GraderReply,
  graderReplySchema,
  GraderRequest,
} from "@dp-wasm/protocol";

import { MAX_TEXT } from "../bounds.ts";
import { truncate } from "../deadline.ts";
import type { RpcPeer } from "../rpc.ts";
import { guardVm } from "../owner.ts";
import type { Artifact, Vm, VmOwner, VmProvider } from "../vm.ts";
import {
  CallParams,
  CompileGraderParams,
  CompileParams,
  LeaseParams,
  LoadParams,
  RecycleParams,
  RunGraderParams,
  VmParams,
} from "./wire.ts";

/** A VM the other end asked for, from its lease until it ended. */
interface Served {
  /** Gives up its lease: its VM, if it gets one, is disposed of. */
  readonly giveUp: AbortController;
  vm: Vm | undefined;
  /** Settles once its lease has settled, and its VM, if any, ended and was reported. */
  done: Promise<void>;
}

/**
 * Exposes `provider` to the other end of `peer`, as the owner of the VMs it
 * leases for it (see `VmOwner`): each from the moment it exists, under the
 * id the other end picked for it, until it ended and that was reported.
 * Whatever ends one, the report comes before any reply that depends on it:
 * to disposing of it, or to its lease failing. When `peer` closes, every
 * lease is given up and every VM disposed of. If a VM's teardown can't be
 * confirmed here, this end can't tell what may still run in it: it closes
 * `peer`, so that the other end, which tears this one down, counts it as
 * lost.
 */
export function serveVmProvider(peer: RpcPeer, provider: VmProvider): void {
  const served = new Map<number, Served>();
  const closed = new AbortController();
  let lastId = -1;
  // Compiled submissions stay here, for later VMs of this provider to load;
  // the other end only gets a reference, unless it asks for their bytes.
  // They live as long as this process, which (in a process pool) serves only
  // one job.
  const artifacts = new Map<number, Artifact>();
  const vm = (vmId: number): Vm => {
    const found = served.get(vmId)?.vm;
    if (found === undefined) throw new Error(`no such VM: ${String(vmId)}`);
    return found;
  };

  peer.handle("lease", async (params) => {
    const { vmId, runtime, options } = LeaseParams.parse(params);
    if (vmId <= lastId) throw new Error("a VM id may be used once");
    lastId = vmId;
    const giveUp = new AbortController();
    const signal = AbortSignal.any([closed.signal, giveUp.signal]);
    const ended = Promise.withResolvers<undefined>();
    const record: Served = { giveUp, vm: undefined, done: Promise.resolve() };
    const owner: VmOwner = {
      signal,
      adopt: (created) => {
        const adopted = guardVm(created);
        record.vm = adopted;
        void adopted.exited.then((exit) => {
          // Cut to fit: a report the other end can't read would be lost.
          const reported =
            exit.detail === undefined ? exit : { ...exit, detail: truncate(exit.detail, MAX_TEXT) };
          peer.emit("exited", { vmId, exit: reported });
          // Closing still delivers the report (see `Channel.close`).
          if (exit.reason === "unconfirmed") peer.close();
          ended.resolve(undefined);
        });
        if (signal.aborted) adopted.dispose();
        return adopted;
      },
    };
    const onAbort = () => record.vm?.dispose();
    signal.addEventListener("abort", onAbort, { once: true });
    served.set(vmId, record);
    const leasing = provider.lease(runtime, options, owner);
    record.done = leasing
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => (record.vm === undefined ? undefined : ended.promise))
      .finally(() => {
        signal.removeEventListener("abort", onAbort);
        served.delete(vmId);
      });
    try {
      await leasing;
      return null;
    } catch (error) {
      // It won't be handed out; how it ended is reported first.
      record.vm?.dispose();
      await record.done;
      throw error;
    }
  });
  peer.handle("compile", async (params) => {
    const p = CompileParams.parse(params);
    const outcome = await vm(p.vmId).compile(p.source, p.fileName, p.timeoutMs);
    if (!outcome.ok || !outcome.value.ok) return outcome;
    const { artifact, diagnostics } = outcome.value;
    if (p.export === true) {
      // A runtime adapter's artifacts are bytes; a remote provider's
      // references stay where they are.
      if (!(artifact instanceof Uint8Array)) throw new Error("the artifact can't be exported");
      return { ok: true, value: { ok: true, artifact, diagnostics } };
    }
    const artifactId = artifacts.size;
    artifacts.set(artifactId, artifact);
    return {
      ok: true,
      value: { ok: true, artifact: { artifactId, byteLength: artifact.byteLength }, diagnostics },
    };
  });
  peer.handle("load", (params) => {
    const p = LoadParams.parse(params);
    const artifact = "artifact" in p ? p.artifact : artifacts.get(p.artifactId);
    if (artifact === undefined) throw new Error("no such artifact");
    return vm(p.vmId).load(artifact, p.timeoutMs, p.executionBudgetMs);
  });
  peer.handle("call", (params) => {
    const p = CallParams.parse(params);
    return vm(p.vmId).call(p.payload);
  });
  peer.handle("compileGrader", (params) => {
    const p = CompileGraderParams.parse(params);
    return vm(p.vmId).compileGrader(p.code, p.timeoutMs);
  });
  peer.handle("runGrader", (params) => {
    const p = RunGraderParams.parse(params);
    const host = graderHostProxy(peer, p.vmId);
    return vm(p.vmId).runGrader(p.artifact, p.test, host, p.timeoutMs);
  });
  peer.handle("recycle", (params) => {
    const p = RecycleParams.parse(params);
    return vm(p.vmId).recycle(p.reset, p.timeoutMs);
  });
  peer.handle("dispose", async (params) => {
    const { vmId } = VmParams.parse(params);
    // Asked for after its lease, always: anything else can't be confirmed.
    if (vmId > lastId) throw new Error(`VM ${String(vmId)} wasn't leased`);
    const record = served.get(vmId);
    if (record !== undefined) {
      record.giveUp.abort(new Error("disposed of"));
      record.vm?.dispose();
      // Its exit is reported first.
      await record.done;
    }
    return null;
  });
  peer.handle("ping", () => "pong");
  peer.onClose(() => {
    closed.abort(new Error("the channel closed"));
  });
}

function graderHostProxy(peer: RpcPeer, vmId: number): GraderHost {
  const send = async (request: GraderRequest): Promise<GraderReply> => {
    const reply = await peer.request("graderRequest", { vmId, request });
    return graderReplySchema(request.type).parse(reply);
  };
  return {
    beginTest: (request) => send(request) as ReturnType<GraderHost["beginTest"]>,
    call: (request) => send(request) as ReturnType<GraderHost["call"]>,
    rejectReply: (request) => send(request) as ReturnType<GraderHost["rejectReply"]>,
    endTest: (request) => send(request) as ReturnType<GraderHost["endTest"]>,
  };
}
