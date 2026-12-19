import {
  BeginTestReply,
  Bytes,
  CallReply,
  EndTestReply,
  fitOutput,
  MAX_TEXT,
  messagePortChannel,
  RejectReplyReply,
  RpcPeer,
  SourceFileSchema,
  truncate,
  type CompileOutcome,
  type GraderBuild,
  type GraderCode,
  type GraderHost,
  type GraderRun,
  type SourceFile,
  type VmOptions,
  type VmOutputChunk,
} from "@dp-wasm/core";

import * as z from "zod";

import { callSwiplStudent } from "./bridge.ts";
import { SwiplBridgeMessageLimitError, type SwiplBridgeModule } from "./foreign-bridge.ts";
import { gradeSwiplCase } from "./grader-cases.ts";
import { SwiplWasm, type SwiplFactory } from "./wasm.ts";
import * as wire from "./worker-protocol.ts";

const codec = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
const MAX_LOAD_REPLY = MAX_TEXT * 12 + 128;
const GRADER_SOURCE = "/dp/compiled_grader.pl";
const GRADER_QLF = "/dp/compiled_grader.qlf";
const GraderCodeSchema = wire.GraderCode;
const SubmissionHeader = z.tuple([z.string().min(1), z.string().min(1)]);

export interface SwiplWorkerModule {
  readonly FS: {
    mkdirTree(path: string): void;
    stat(path: string): { size: number };
    readFile(path: string): Uint8Array;
    writeFile(path: string, value: string | Uint8Array): void;
  };
  readonly prolog: { call(goal: string): unknown };
}

/** One runtime instance on an isolated worker's port. */
export function serveSwiplWorker(
  port: MessagePort,
  initialize: SwiplFactory<SwiplWorkerModule>,
): void {
  const peer = new RpcPeer(messagePortChannel(port), { maxIncomingRequests: 1 });
  let vm: WorkerVm | undefined;
  const current = () => {
    if (vm === undefined) throw new Error("SWI-Prolog worker has not booted");
    return vm;
  };

  peer.handle("boot", async (params) => {
    if (vm !== undefined) throw new Error("SWI-Prolog worker has already booted");
    const { options, assets } = wire.WorkerBoot.parse(params);
    const output = new WorkerOutput(peer, options.outputBytes);
    const runtime = await SwiplWasm.compile(assets.wasm, assets.data);
    const guest = await runtime.boot(initialize, {
      memoryBytes: options.memoryBytes,
      stdout: (chunk) => {
        output.write("stdout", chunk);
      },
      stderr: (chunk) => {
        output.write("stderr", chunk);
      },
    });
    vm = new WorkerVm(guest.module, guest.bridge, guest.flushOutput, output, options);
    vm.install(assets.library);
    guest.flushOutput();
    return null;
  });
  peer.handle("compile", (params) => current().compile(SourceFileSchema.parse(params)));
  peer.handle("load", (params) => current().load(Bytes.parse(params)));
  peer.handle("call", (params) => current().call(Bytes.parse(params)));
  peer.handle("compileGrader", (params) => current().compileGrader(GraderCodeSchema.parse(params)));
  peer.handle("validateGrader", (params) => current().validateGrader(Bytes.parse(params)));
  peer.handle("runGrader", (params) => {
    const { artifact, test } = wire.RunCase.parse(params);
    return current().runGrader(artifact, test, graderHost(peer));
  });
  peer.handle("recycle", () => {
    current().recycle();
    return null;
  });
}

class WorkerVm {
  #loaded: Uint8Array | undefined;
  readonly module: SwiplWorkerModule;
  readonly bridge: SwiplBridgeModule;
  readonly flush: () => void;
  readonly output: WorkerOutput;
  readonly options: VmOptions;

  constructor(
    module: SwiplWorkerModule,
    bridge: SwiplBridgeModule,
    flush: () => void,
    output: WorkerOutput,
    options: VmOptions,
  ) {
    this.module = module;
    this.bridge = bridge;
    this.flush = flush;
    this.output = output;
    this.options = options;
  }

  install(library: SourceFile[]): void {
    this.module.FS.mkdirTree("/dp");
    for (const file of library) this.#writeSource("/dp", file);
    const role = this.options.role;
    const root = rootOf(role);
    this.module.FS.mkdirTree(root);
    const entry =
      role === "student"
        ? "working_directory(_, '/submission'), use_module('/dp/student_bridge.pl', [])."
        : "asserta(user:file_search_path(library, '/dp'))," +
          "working_directory(_, '/grader'), use_module('/dp/grader_compiler.pl', [])," +
          "use_module('/dp/grader_cases.pl', []).";
    if (this.module.prolog.call(entry) !== true)
      throw new Error("Could not load the SWI-Prolog stub");
  }

  compile(file: SourceFile): CompileOutcome {
    this.#role("student");
    try {
      const fileName = file.fileName.endsWith(".pl") ? file.fileName : `${file.fileName}.pl`;
      const path = this.#writeSource("/submission", { ...file, fileName });
      const result = wire.StudentCompile.parse(
        decode(this.bridge.compileSubmission(codec.encode(path), MAX_LOAD_REPLY)),
      );
      if (result[0] === "error") return { ok: false, diagnostics: [result[1]] };
      const qlfPath = path.slice(0, -3) + ".qlf";
      const artifact = this.#packQlf(qlfPath, [fileName, result[1]]);
      if (artifact === undefined) {
        return { ok: false, diagnostics: ["The compiled submission exceeds the artifact limit."] };
      }
      return { ok: true, artifact, diagnostics: [] };
    } finally {
      this.flush();
    }
  }

  load(artifact: Uint8Array): z.infer<typeof wire.Status> {
    this.#role("student");
    try {
      if (this.#loaded !== undefined) return sameArtifact(this.#loaded, artifact);
      const { header, qlf } = this.#unpackQlf(artifact);
      const [fileName, module] = SubmissionHeader.parse(header);
      if (!fileName.endsWith(".pl")) throw new Error("Invalid SWI-Prolog submission name");
      const path = this.#writeSource("/submission", {
        fileName: fileName.slice(0, -3) + ".qlf",
        source: qlf,
      });
      const result = wire.StudentLoad.parse(
        decode(this.bridge.loadSubmission(encode([path, module]), MAX_LOAD_REPLY)),
      );
      if (result[0] === "error") return { ok: false, error: result[1] };
      this.#loaded = artifact;
      return { ok: true };
    } finally {
      this.flush();
    }
  }

  call(payload: Uint8Array): Uint8Array | null {
    this.#role("student");
    if (this.#loaded === undefined) throw new Error("SWI-Prolog submission is not loaded");
    try {
      return callSwiplStudent(this.bridge, payload, this.options.payloadBytes);
    } catch (error) {
      // The foreign bridge refused the copy. Signal overflow separately
      // from worker failure without sending the oversized bytes over RPC.
      if (error instanceof SwiplBridgeMessageLimitError) return null;
      throw error;
    } finally {
      this.flush();
    }
  }

  compileGrader(code: GraderCode): GraderBuild {
    this.#role("grader");
    try {
      const compileOnly = (code.compileOnly ?? []).map((file) =>
        this.#writeSource("/grader", file),
      );
      const include = code.include.map((file) => this.#writeSource("/grader", file));
      const script = this.#writeSource("/grader", code);
      const limit = 12 * this.options.artifactBytes + MAX_LOAD_REPLY;
      const reply = wire.Build.safeParse(
        decode(
          this.bridge.compileBuild(encode([script, compileOnly, include, GRADER_SOURCE]), limit),
        ),
      );
      if (!reply.success) return { ok: false, error: truncate(reply.error.message, MAX_TEXT) };
      const [status] = reply.data;
      if (status === "error") return { ok: false, error: truncate(reply.data[1], MAX_TEXT) };
      const [, tests] = reply.data;
      if (this.module.FS.stat(GRADER_QLF).size > this.options.artifactBytes) {
        return { ok: false, error: "The compiled grader exceeds the artifact limit." };
      }
      return { ok: true, artifact: this.module.FS.readFile(GRADER_QLF), tests };
    } finally {
      this.flush();
    }
  }

  validateGrader(artifact: Uint8Array): z.infer<typeof wire.GraderValidation> {
    this.#role("grader");
    try {
      if (artifact.byteLength === 0 || artifact.byteLength > this.options.artifactBytes) {
        throw new Error("Invalid SWI-Prolog grader artifact size");
      }
      if (this.module.prolog.call("use_module('/dp/grader_validator.pl', []).") !== true) {
        throw new Error("Could not load the SWI-Prolog grader validator");
      }
      this.module.FS.writeFile(GRADER_QLF, artifact);
      const limit = 12 * this.options.artifactBytes + MAX_LOAD_REPLY;
      const reply = wire.Build.parse(
        decode(this.bridge.validateGrader(codec.encode(GRADER_QLF), limit)),
      );
      return reply[0] === "error"
        ? { ok: false, error: truncate(reply[1], MAX_TEXT) }
        : { ok: true, tests: reply[1] };
    } finally {
      this.flush();
    }
  }

  async runGrader(artifact: Uint8Array, test: number, host: GraderHost): Promise<GraderRun> {
    this.#role("grader");
    try {
      if (this.#loaded === undefined) {
        if (artifact.byteLength === 0 || artifact.byteLength > this.options.artifactBytes) {
          throw new Error("Invalid SWI-Prolog grader artifact size");
        }
        this.module.FS.writeFile(GRADER_QLF, artifact);
        this.bridge.loadGraderCases(codec.encode(GRADER_QLF));
        this.#loaded = artifact;
      } else {
        const same = sameArtifact(this.#loaded, artifact);
        if (!same.ok) return same;
      }
      return await gradeSwiplCase(this.bridge, test, host, this.options.payloadBytes);
    } finally {
      this.flush();
    }
  }

  recycle(): void {
    if (this.options.role === "student") this.bridge.finishStudentSession();
    this.flush();
    this.output.reset();
  }

  #role(role: VmOptions["role"]): void {
    if (this.options.role !== role) throw new Error(`Expected a SWI-Prolog ${role} VM`);
  }

  #packQlf(path: string, metadata: unknown): Uint8Array | undefined {
    const header = encode(metadata);
    const size = 4 + header.byteLength + this.module.FS.stat(path).size;
    if (size > this.options.artifactBytes) return undefined;
    const artifact = new Uint8Array(size);
    new DataView(artifact.buffer).setUint32(0, header.byteLength, true);
    artifact.set(header, 4);
    artifact.set(this.module.FS.readFile(path), 4 + header.byteLength);
    return artifact;
  }

  #unpackQlf(artifact: Uint8Array): { header: unknown; qlf: Uint8Array } {
    if (artifact.byteLength < 4 || artifact.byteLength > this.options.artifactBytes) {
      throw new Error("Invalid SWI-Prolog artifact size");
    }
    const end = 4 + new DataView(artifact.buffer, artifact.byteOffset, 4).getUint32(0, true);
    if (end >= artifact.byteLength) throw new Error("Invalid SWI-Prolog artifact header");
    return { header: decode(artifact.subarray(4, end)), qlf: artifact.subarray(end) };
  }

  #writeSource(root: string, file: { fileName: string; source: string | Uint8Array }): string {
    const fileName = file.fileName.replaceAll("\\", "/");
    if (
      fileName.includes("\0") ||
      fileName.split("/").some((part) => part === "" || part === "." || part === "..")
    )
      throw new Error("Invalid Prolog source path");
    const path = `${root}/${fileName}`;
    this.module.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")));
    this.module.FS.writeFile(path, file.source);
    return path;
  }
}

class WorkerOutput {
  readonly #peer: RpcPeer;
  readonly #max: number;
  #remaining: number;
  #limited = false;

  constructor(peer: RpcPeer, max: number) {
    this.#peer = peer;
    this.#max = max;
    this.#remaining = max;
  }

  write(stream: VmOutputChunk[0], text: string): void {
    if (this.#limited) return;
    const chunk = fitOutput(text, this.#remaining);
    this.#remaining -= chunk.bytes;
    if (chunk.text !== "") this.#peer.emit("output", [stream, chunk.text]);
    if (chunk.text.length !== text.length) {
      this.#limited = true;
      this.#peer.emit("outputLimit", null);
    }
  }

  reset(): void {
    this.#remaining = this.#max;
  }
}

function graderHost(peer: RpcPeer): GraderHost {
  return {
    beginTest: async (request) => BeginTestReply.parse(await peer.request("grader", request)),
    call: async (request) => CallReply.parse(await peer.request("grader", request)),
    rejectReply: async (request) => RejectReplyReply.parse(await peer.request("grader", request)),
    endTest: async (request) => EndTestReply.parse(await peer.request("grader", request)),
  };
}

function sameArtifact(loaded: Uint8Array, requested: Uint8Array): z.infer<typeof wire.Status> {
  return loaded.byteLength === requested.byteLength &&
    loaded.every((byte, i) => byte === requested[i])
    ? { ok: true }
    : { ok: false, error: "The VM already loaded a different artifact." };
}

function rootOf(role: VmOptions["role"]): string {
  return role === "student" ? "/submission" : "/grader";
}

function encode(value: unknown): Uint8Array {
  return codec.encode(JSON.stringify(value));
}

function decode(bytes: Uint8Array): unknown {
  return JSON.parse(text.decode(bytes)) as unknown;
}
