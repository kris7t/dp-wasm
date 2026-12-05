/**
 * Serving a {@link VmProvider} over an {@link RpcPeer}, and using one.
 *
 * The serving side (e.g. a sandbox host process) is in the untrusted zone, so
 * the client validates everything it receives.
 */
import {
  Bytes,
  dispatchGraderRequest,
  type GraderHost,
  type GraderReply,
  graderReplySchema,
  GraderRequest,
} from "@dp-wasm/protocol";
import * as z from "zod";

import { RpcClosedError, type RpcPeer } from "./rpc.ts";
import type {
  CompileOutcome,
  GraderCode,
  GraderRun,
  Outcome,
  Vm,
  VmCallOutcome,
  VmExit,
  VmOptions,
  VmProvider,
} from "./vm.ts";

const VmOptionsSchema = z.strictObject({
  role: z.enum(["student", "grader"]),
  memoryBytes: z.int().positive(),
  outputBytes: z.int().positive(),
  payloadBytes: z.int().positive(),
});

const LeaseParams = z.strictObject({ runtime: z.string(), options: VmOptionsSchema });
const LeaseResult = z.strictObject({ vmId: z.int() });
const VmParams = z.strictObject({ vmId: z.int() });
const CompileParams = VmParams.extend({
  source: z.string(),
  fileName: z.string(),
  timeoutMs: z.int(),
});
const LoadParams = VmParams.extend({
  artifact: Bytes,
  timeoutMs: z.int(),
  executionBudgetMs: z.int().positive(),
});
const CallParams = VmParams.extend({ payload: Bytes });
const SourceFileSchema = z.strictObject({ fileName: z.string(), source: z.string() });
const RunGraderParams = VmParams.extend({
  code: SourceFileSchema.extend({ include: z.array(SourceFileSchema) }),
  timeoutMs: z.int(),
});
const GraderRequestParams = VmParams.extend({ request: z.unknown() });

const VmExitSchema = z.strictObject({
  reason: z.enum(["disposed", "crashed", "output_limit", "timeout"]),
  detail: z.string().max(10_000).optional(),
  output: z.array(z.tuple([z.enum(["stdout", "stderr"]), z.string()])).optional(),
  studentVmMs: z.number().nonnegative().optional(),
});
const ExitedEvent = VmParams.extend({ exit: VmExitSchema });

const Failure = z.strictObject({
  ok: z.literal(false),
  failure: z.strictObject({
    kind: z.enum(["crashed", "output_limit", "protocol_error", "timeout"]),
    detail: z.string().max(10_000).optional(),
  }),
});
const outcome = <T extends z.ZodType>(value: T) =>
  z.union([z.strictObject({ ok: z.literal(true), value }), Failure]);

const Diagnostics = z.array(z.string());
const CompileOutcomeSchema = outcome(
  z.union([
    z.strictObject({ ok: z.literal(true), artifact: Bytes, diagnostics: Diagnostics }),
    z.strictObject({ ok: z.literal(false), diagnostics: Diagnostics }),
  ]),
);
// A JSON channel drops `value: undefined` (see Channel).
const LoadOutcome = z.union([
  z
    .strictObject({ ok: z.literal(true), value: z.undefined().optional() })
    .transform(() => ({ ok: true as const, value: undefined })),
  Failure,
]);
const CallTiming = { studentVmMs: z.number().nonnegative().optional() };
const CallOutcome = z.union([
  z.strictObject({ ok: z.literal(true), value: Bytes, ...CallTiming }),
  Failure.extend(CallTiming),
]);
const GraderRunOutcome = outcome(
  z.union([
    z.strictObject({ ok: z.literal(true) }),
    z.strictObject({ ok: z.literal(false), error: z.string() }),
  ]),
);

// ---- Serving side ----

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

// ---- Client side ----

/** A {@link VmProvider} whose VMs live on the other end of `peer`. */
export class RemoteVmProvider implements VmProvider {
  readonly #peer: RpcPeer;
  readonly #vms = new Map<number, RemoteVm>();

  constructor(peer: RpcPeer) {
    this.#peer = peer;
    peer.onEvent("exited", (params) => {
      const event = ExitedEvent.safeParse(params);
      if (event.success) this.#vms.get(event.data.vmId)?.markExited(event.data.exit);
    });
    peer.handle("graderRequest", async (params) => {
      const { vmId, request } = GraderRequestParams.parse(params);
      const host = this.#vms.get(vmId)?.graderHost;
      if (host === undefined) throw new Error("no grader is running in this VM");
      return dispatchGraderRequest(host, GraderRequest.parse(request));
    });
    peer.onClose(() => {
      for (const vm of this.#vms.values()) {
        vm.markExited({ reason: "crashed", detail: "the host process exited" });
      }
      this.#vms.clear();
    });
  }

  async lease(runtime: string, options: VmOptions): Promise<Vm> {
    const { vmId } = LeaseResult.parse(await this.#peer.request("lease", { runtime, options }));
    const vm = new RemoteVm(this.#peer, vmId, runtime, () => this.#vms.delete(vmId));
    this.#vms.set(vmId, vm);
    return vm;
  }

  close(): Promise<void> {
    this.#peer.close();
    return Promise.resolve();
  }
}

class RemoteVm implements Vm {
  readonly runtime: string;
  readonly exited: Promise<VmExit>;
  graderHost: GraderHost | undefined;
  readonly #peer: RpcPeer;
  readonly #vmId: number;
  readonly #forget: () => void;
  #resolveExited!: (exit: VmExit) => void;
  #exit: VmExit | undefined;
  #disposing = false;

  constructor(peer: RpcPeer, vmId: number, runtime: string, forget: () => void) {
    this.#peer = peer;
    this.#vmId = vmId;
    this.runtime = runtime;
    this.#forget = forget;
    this.exited = new Promise((resolve) => {
      this.#resolveExited = resolve;
    });
  }

  /** Not narrowed by TypeScript across awaits, unlike reading `#exit` directly. */
  #currentExit(): VmExit | undefined {
    return this.#exit ?? (this.#disposing ? { reason: "disposed" } : undefined);
  }

  markExited(exit: VmExit): void {
    if (this.#exit !== undefined) return;
    this.#exit = exit;
    this.#forget();
    this.#resolveExited(exit);
  }

  compile(source: string, fileName: string, timeoutMs: number): Promise<Outcome<CompileOutcome>> {
    return this.#request(CompileOutcomeSchema, "compile", { source, fileName, timeoutMs });
  }

  load(
    artifact: Uint8Array,
    timeoutMs: number,
    executionBudgetMs: number,
  ): Promise<Outcome<undefined>> {
    return this.#request(LoadOutcome, "load", { artifact, timeoutMs, executionBudgetMs });
  }

  call(payload: Uint8Array): Promise<VmCallOutcome> {
    return this.#request(CallOutcome, "call", { payload });
  }

  async runGrader(
    code: GraderCode,
    host: GraderHost,
    timeoutMs: number,
  ): Promise<Outcome<GraderRun>> {
    this.graderHost = host;
    try {
      return await this.#request(GraderRunOutcome, "runGrader", { code, timeoutMs });
    } finally {
      this.graderHost = undefined;
    }
  }

  dispose(): void {
    if (this.#currentExit() !== undefined) return;
    this.#disposing = true;
    const finish = () => {
      this.markExited({ reason: "disposed" });
    };
    // The host sends the exit event (including output) before acknowledging disposal.
    void this.#peer.request("dispose", { vmId: this.#vmId }).then(finish, finish);
  }

  async #request<T>(
    schema: z.ZodType<T>,
    method: string,
    params: object,
  ): Promise<T | VmOperationFailure> {
    const stopped = this.#currentExit();
    if (stopped !== undefined) return exitFailure(stopped);
    try {
      const result = await this.#peer.request(method, { vmId: this.#vmId, ...params });
      const parsed = schema.safeParse(result);
      if (parsed.success) return parsed.data;
      return { ok: false, failure: { kind: "protocol_error", detail: `invalid ${method} reply` } };
    } catch (error) {
      const exit = this.#currentExit();
      if (exit !== undefined) return exitFailure(exit);
      const detail = error instanceof RpcClosedError ? "the host process exited" : String(error);
      return { ok: false, failure: { kind: "crashed", detail } };
    }
  }
}

type VmOperationFailure = Extract<Outcome<never>, { ok: false }>;

function exitFailure(exit: VmExit): VmOperationFailure {
  return {
    ok: false,
    failure: {
      kind: exit.reason === "disposed" ? "crashed" : exit.reason,
      ...detail(exit.detail ?? (exit.reason === "disposed" ? "disposed" : undefined)),
    },
  };
}

function detail(value: string | undefined): { detail?: string } {
  return value === undefined ? {} : { detail: value };
}
