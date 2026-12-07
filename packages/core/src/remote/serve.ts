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

import type { RpcPeer } from "../rpc.ts";
import { type Artifact, TeardownError, type Vm, type VmProvider } from "../vm.ts";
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

/**
 * Exposes `provider` to the other end of `peer`, owning the VMs it leases
 * for it until `peer` closes: then the VMs are disposed of, and leases still
 * going abandoned (see `VmProvider.lease`). If a VM's teardown fails here,
 * this end can't tell what may still run in it: it closes `peer`, so that
 * the other end, which tears this one down, counts it as lost.
 */
export function serveVmProvider(peer: RpcPeer, provider: VmProvider): void {
  const vms = new Map<number, Vm>();
  const closed = new AbortController();
  const unconfirmed = (error: unknown) => {
    if (error instanceof TeardownError) peer.close();
  };
  // Compiled submissions stay here, for later VMs of this provider to load;
  // the other end only gets a reference, unless it asks for their bytes.
  // They live as long as this process, which (in a process pool) serves only
  // one job.
  const artifacts = new Map<number, Artifact>();
  let nextId = 0;
  const vm = (vmId: number): Vm => {
    const found = vms.get(vmId);
    if (found === undefined) throw new Error(`no such VM: ${String(vmId)}`);
    return found;
  };

  peer.handle("lease", async (params) => {
    const { runtime, options } = LeaseParams.parse(params);
    let leased: Vm;
    try {
      leased = await provider.lease(runtime, options, closed.signal);
    } catch (error) {
      unconfirmed(error);
      throw error;
    }
    if (closed.signal.aborted) {
      // Closed as the lease settled: the VM is still this end's to dispose of.
      leased.dispose();
      void leased.exited.then(undefined, unconfirmed);
      throw closed.signal.reason as Error;
    }
    const vmId = nextId++;
    vms.set(vmId, leased);
    void leased.exited.then((exit) => {
      vms.delete(vmId);
      peer.emit("exited", { vmId, exit });
    }, unconfirmed);
    return { vmId };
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
    const leased = vms.get(VmParams.parse(params).vmId);
    leased?.dispose();
    // A teardown that failed closes the channel (see `lease`).
    await leased?.exited.catch(() => undefined);
    return null;
  });
  peer.handle("ping", () => "pong");
  peer.onClose(() => {
    closed.abort(new Error("the channel closed"));
    for (const leased of vms.values()) leased.dispose();
    vms.clear();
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
