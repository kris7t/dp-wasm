/**
 * Serving VMs to the coordinator over a {@link Channel}, e.g. from a sandbox
 * host process: the shell of a {@link HostServer}, which decides what
 * becomes of each VM; here, runtime adapters boot them, and their
 * operations run.
 */
import { type GraderHost, type GraderReply, graderReplySchema, GraderRequest } from "../grader.ts";
import { type Address, Mailbox } from "../mailbox.ts";
import { guardVm } from "../owner.ts";
import type { Channel } from "../rpc.ts";
import type { Artifact, RuntimeAdapter, Vm, VmOwner } from "../vm.ts";
import { HostServer, type Reply, type ServerMessage } from "./server.ts";
import {
  CallParams,
  CompileGraderParams,
  CompileParams,
  LoadParams,
  RecycleParams,
  RunGraderParams,
} from "./wire.ts";

export interface ServeHostOptions {
  /** Runtimes to boot VMs of, by id. */
  adapters: readonly RuntimeAdapter[];
  /** Called once the channel closed, and every VM was told to stop. */
  onClosed?: () => void;
}

/**
 * Serves VMs of `adapters` to the coordinator at the other end of `channel`
 * (see {@link HostServer}). Each VM boots when it is leased: nothing boots
 * ahead, since a VM booting next to a running one would take CPU from it,
 * and from the student code it runs.
 */
export function serveHost(channel: Channel, options: ServeHostOptions): void {
  const adapters = new Map(options.adapters.map((adapter) => [adapter.id, adapter]));
  const mailbox = new Mailbox();
  /** The VMs, once created, by id. */
  const vms = new Map<number, Vm>();
  /** Gives up each boot still going. */
  const boots = new Map<number, AbortController>();
  /** Grader requests waiting for the coordinator's reply. */
  const requests = new Map<number, (reply: Reply) => void>();
  let nextRequest = 0;
  // Compiled submissions stay here, for later VMs to load; the coordinator
  // only gets a reference, unless it asks for their bytes. They live as long
  // as this host, which serves only one job.
  const artifacts = new Map<number, Artifact>();

  const made: { server?: HostServer } = {};
  const post: Address<ServerMessage> = (message) => {
    mailbox.post(() => {
      made.server?.receive(message);
    });
  };

  const boot = (
    vmId: number,
    runtime: string,
    vmOptions: Parameters<RuntimeAdapter["boot"]>[0],
  ) => {
    const controller = new AbortController();
    boots.set(vmId, controller);
    const owner: VmOwner = {
      signal: controller.signal,
      adopt: (created) => {
        const vm = guardVm(created);
        vms.set(vmId, vm);
        void vm.exited.then((exit) => {
          post({ type: "exited", vmId, exit });
        });
        post({ type: "created", vmId });
        return vm;
      },
    };
    const adapter = adapters.get(runtime);
    const booting =
      adapter === undefined
        ? Promise.reject(new Error(`unknown runtime: ${runtime}`))
        : // Settles only once the adapter is done: until then it may still adopt a VM.
          Promise.resolve().then(() => adapter.boot(vmOptions, owner));
    booting.then(
      () => {
        boots.delete(vmId);
        post({ type: "booted", vmId });
      },
      (error: unknown) => {
        boots.delete(vmId);
        post({ type: "bootFailed", vmId, error: String(error) });
      },
    );
  };

  const graderHost = (vmId: number): GraderHost => {
    const send = async (request: GraderRequest): Promise<GraderReply> => {
      const { promise, resolve } = Promise.withResolvers<Reply>();
      const id = nextRequest++;
      requests.set(id, resolve);
      post({ type: "request", request: id, method: "graderRequest", params: { vmId, request } });
      const reply = await promise;
      if (!reply.ok) throw new Error(reply.error);
      return graderReplySchema(request.type).parse(reply.result);
    };
    return {
      beginTest: (request) => send(request) as ReturnType<GraderHost["beginTest"]>,
      call: (request) => send(request) as ReturnType<GraderHost["call"]>,
      rejectReply: (request) => send(request) as ReturnType<GraderHost["rejectReply"]>,
      endTest: (request) => send(request) as ReturnType<GraderHost["endTest"]>,
    };
  };

  /** Runs an operation on a VM; parsing its parameters is part of it. */
  const operate = async (vm: Vm, vmId: number, method: string, params: unknown) => {
    switch (method) {
      case "compile": {
        const p = CompileParams.parse(params);
        const outcome = await vm.compile(p.source, p.fileName, p.timeoutMs);
        if (!outcome.ok || !outcome.value.ok) return outcome;
        const { artifact, diagnostics } = outcome.value;
        if (p.export === true) {
          // A runtime adapter's artifacts are bytes.
          if (!(artifact instanceof Uint8Array)) throw new Error("the artifact can't be exported");
          return { ok: true, value: { ok: true, artifact, diagnostics } };
        }
        const artifactId = artifacts.size;
        artifacts.set(artifactId, artifact);
        return {
          ok: true,
          value: {
            ok: true,
            artifact: { artifactId, byteLength: artifact.byteLength },
            diagnostics,
          },
        };
      }
      case "load": {
        const p = LoadParams.parse(params);
        const artifact = "artifact" in p ? p.artifact : artifacts.get(p.artifactId);
        if (artifact === undefined) throw new Error("no such artifact");
        return vm.load(artifact, p.timeoutMs, p.executionBudgetMs);
      }
      case "call":
        return vm.call(CallParams.parse(params).payload);
      case "compileGrader": {
        const p = CompileGraderParams.parse(params);
        return vm.compileGrader(p.code, p.timeoutMs);
      }
      case "runGrader": {
        const p = RunGraderParams.parse(params);
        return vm.runGrader(p.artifact, p.test, graderHost(vmId), p.timeoutMs);
      }
      case "recycle": {
        const p = RecycleParams.parse(params);
        return vm.recycle(p.reset, p.timeoutMs);
      }
      default:
        throw new Error(`no such method: ${method}`);
    }
  };

  const server = new HostServer({
    send: (message) => {
      try {
        channel.send(message);
        return true;
      } catch {
        return false;
      }
    },
    close: () => {
      channel.close();
    },
    boot,
    abortBoot: (vmId) => {
      boots.get(vmId)?.abort(new Error("disposed of"));
    },
    disposeVm: (vmId) => {
      vms.get(vmId)?.dispose();
    },
    operate: (id, vmId, method, params) => {
      const vm = vms.get(vmId);
      if (vm === undefined) throw new Error(`no VM ${String(vmId)} to operate on`);
      operate(vm, vmId, method, params).then(
        (result: unknown) => {
          post({ type: "answer", id, reply: { ok: true, result } });
        },
        (error: unknown) => {
          post({ type: "answer", id, reply: { ok: false, error: String(error) } });
        },
      );
    },
    replied: (request, reply) => {
      const resolve = requests.get(request);
      requests.delete(request);
      resolve?.(reply);
    },
    closed: () => {
      for (const controller of boots.values()) controller.abort(new Error("the channel closed"));
      options.onClosed?.();
    },
  });
  made.server = server;
  channel.onMessage((message) => {
    post({ type: "received", message });
  });
  channel.onClose(() => {
    post({ type: "ended" });
  });
}
