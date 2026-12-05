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
import type { Vm, VmProvider } from "../vm.ts";
import {
  CallParams,
  CompileParams,
  LeaseParams,
  LoadParams,
  RunGraderParams,
  VmParams,
} from "./wire.ts";

/** Exposes `provider` to the other end of `peer`. */
export function serveVmProvider(peer: RpcPeer, provider: VmProvider): void {
  const vms = new Map<number, Vm>();
  let nextId = 0;
  const vm = (vmId: number): Vm => {
    const found = vms.get(vmId);
    if (found === undefined) throw new Error(`no such VM: ${String(vmId)}`);
    return found;
  };

  peer.handle("lease", async (params) => {
    const { runtime, options } = LeaseParams.parse(params);
    const leased = await provider.lease(runtime, options);
    const vmId = nextId++;
    vms.set(vmId, leased);
    void leased.exited.then((exit) => {
      vms.delete(vmId);
      peer.emit("exited", { vmId, exit });
    });
    return { vmId };
  });
  peer.handle("compile", (params) => {
    const p = CompileParams.parse(params);
    return vm(p.vmId).compile(p.source, p.fileName, p.timeoutMs);
  });
  peer.handle("load", (params) => {
    const p = LoadParams.parse(params);
    return vm(p.vmId).load(p.artifact, p.timeoutMs, p.executionBudgetMs);
  });
  peer.handle("call", (params) => {
    const p = CallParams.parse(params);
    return vm(p.vmId).call(p.payload);
  });
  peer.handle("runGrader", (params) => {
    const p = RunGraderParams.parse(params);
    const host = graderHostProxy(peer, p.vmId);
    return vm(p.vmId).runGrader(p.code, host, p.timeoutMs);
  });
  peer.handle("dispose", async (params) => {
    const leased = vms.get(VmParams.parse(params).vmId);
    leased?.dispose();
    await leased?.exited;
    return null;
  });
  peer.handle("ping", () => "pong");
  peer.onClose(() => {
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
    endTest: (request) => send(request) as ReturnType<GraderHost["endTest"]>,
  };
}
