import {
  BeginTestReply,
  Bytes,
  CallReply,
  EndTestReply,
  fitOutput,
  graderArtifactSize,
  type LanguageRequest,
  MAX_DIAGNOSTICS,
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
  type LanguageReply,
  type SourceFile,
  type VmOptions,
  type VmOutputChunk,
} from "@dp-wasm/core";

import * as z from "zod";

import { callSwiplStudent } from "./bridge.ts";
import { SwiplBridgeMessageLimitError, type SwiplBridgeModule } from "./foreign-bridge.ts";
import { gradeSwiplCase } from "./grader-cases.ts";
import { writeBuildFile } from "./qlf.ts";
import { SwiplWasm, type SwiplFactory, type SwiplWorkerModule } from "./wasm.ts";
import * as wire from "./worker-protocol.ts";

const codec = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
const MAX_LOAD_REPLY = MAX_TEXT * 12 + 128;
const MAX_COMPILE_REPLY = (MAX_DIAGNOSTICS + 1) * (MAX_LOAD_REPLY + 128);
/** Largest reply of a language VM: completions with their documentation. */
const MAX_LANGUAGE_REPLY = 8 * 1024 * 1024;
/** Grading asks one thing at a time; the editor, several, which are answered in turn. */
const MAX_REQUESTS = 64;
const GRADER_SOURCE = "/dp/compiled_grader.pl";
const GRADER_QLF = "/dp/compiled_grader.qlf";
const GraderCodeSchema = wire.GraderCode;
const SubmissionHeader = z.tuple([z.string().min(1), z.string().min(1)]);

/** One runtime instance on an isolated worker's port. */
export function serveSwiplWorker(
  port: MessagePort,
  initialize: SwiplFactory<SwiplWorkerModule>,
): void {
  const peer = new RpcPeer(messagePortChannel(port), {
    maxIncomingRequests: MAX_REQUESTS,
  });
  let vm: WorkerVm | undefined;
  const cancellation = new Cancellation();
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
      stdin: () => cancellation.read(),
    });
    vm = new WorkerVm(guest.module, guest.bridge, guest.flushOutput, output, options);
    if (assets.language === undefined) vm.install(assets.runtime);
    else vm.installLanguage(assets.runtime, assets.language.manual);
    guest.flushOutput();
    return null;
  });
  peer.handle("compile", (params) => current().compile(SourceFileSchema.parse(params)));
  peer.handle("load", (params) => current().load(Bytes.parse(params)));
  peer.handle("call", (params) => current().call(Bytes.parse(params)));
  peer.handle("compileGrader", (params) => current().compileGrader(GraderCodeSchema.parse(params)));
  peer.handle("validateGrader", (params) =>
    current().validateGrader(wire.GraderFiles.parse(params)),
  );
  peer.handle("runGrader", (params) => {
    const { test, ...files } = wire.RunCase.parse(params);
    return current().runGrader(files, test, graderHost(peer));
  });
  peer.handle("language", (params) => {
    const { request, cancelled } = wire.LanguageParams.parse(params);
    if (request.op === "check" && !cancellation.start(cancelled))
      return { ok: false, error: "The check was cancelled." } satisfies LanguageReply;
    return current().language(request);
  });
  peer.handle("recycle", () => {
    current().recycle();
    return null;
  });
}

/**
 * Tells the language VM's check, through its standard input, that it is
 * cancelled: `language.pl` polls it for a byte.
 */
class Cancellation {
  /** The running check's, shared with the host. */
  #cancelled: Int32Array | undefined;
  #told = false;

  /** For the check that starts; `false` if it needn't. */
  start(cancelled: Int32Array | undefined): boolean {
    this.#cancelled = cancelled;
    this.#told = false;
    return !this.#isCancelled();
  }

  /** One byte at a time, so that none is left in SWI-Prolog's buffer. */
  read(): number | null {
    this.#told = !this.#told && this.#isCancelled();
    return this.#told ? 10 : null;
  }

  #isCancelled(): boolean {
    return this.#cancelled !== undefined && Atomics.load(this.#cancelled, 0) !== 0;
  }
}

class WorkerVm {
  #loaded: Uint8Array | undefined;
  #loadedModules: Uint8Array[] = [];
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

  install(runtime: Uint8Array): void {
    this.module.FS.mkdirTree("/dp");
    const role = this.options.role;
    writeBuildFile(
      this.module.FS,
      role === "student" ? "/dp/student_bridge.qlf" : "/dp/grader.qlf",
      runtime,
    );
    const root = rootOf(role);
    this.module.FS.mkdirTree(root);
    const entry =
      role === "student"
        ? "working_directory(_, '/submission'), use_module('/dp/student_bridge.qlf', [])."
        : "asserta(user:file_search_path(library, '/dp'))," +
          "working_directory(_, '/grader'), use_module('/dp/grader.qlf', []).";
    if (this.module.prolog.call(entry) !== true)
      throw new Error("Could not load the SWI-Prolog stub");
  }

  /** The editor's language VM: it reads the student's source, and never loads it. */
  installLanguage(runtime: Uint8Array, manual: Uint8Array | null): void {
    this.module.FS.mkdirTree("/dp");
    this.module.FS.mkdirTree(rootOf("student"));
    writeBuildFile(this.module.FS, "/dp/language.qlf", runtime);
    if (manual !== null) writeBuildFile(this.module.FS, "/dp/manual.qlf", manual);
    const entry =
      (manual === null ? "" : "use_module('/dp/manual.qlf', []), ") +
      "use_module('/dp/language.qlf', []).";
    if (this.module.prolog.call(entry) !== true)
      throw new Error("Could not load the SWI-Prolog language support");
  }

  language(request: LanguageRequest): LanguageReply {
    try {
      return answerLanguage(this.bridge, request);
    } finally {
      this.flush();
      // What the VM prints is dropped, so that it doesn't add up.
      this.output.reset();
    }
  }

  compile(file: SourceFile): CompileOutcome {
    this.#role("student");
    try {
      const fileName = file.fileName.endsWith(".pl") ? file.fileName : `${file.fileName}.pl`;
      const path = this.#writeSource("/submission", { ...file, fileName });
      const result = wire.StudentCompile.parse(
        decode(this.bridge.compileSubmission(codec.encode(path), MAX_COMPILE_REPLY)),
      );
      if (result[0] === "error") return { ok: false, diagnostics: result[1] };
      const qlfPath = path.slice(0, -3) + ".qlf";
      const artifact = this.#packQlf(qlfPath, [fileName, result[1]]);
      if (artifact === undefined) {
        return { ok: false, diagnostics: [wire.ARTIFACT_LIMIT] };
      }
      return { ok: true, artifact, diagnostics: result[2] };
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
      // QLF records its output path and source timestamp. Keep both stable
      // across builds, including when a file changes position in the manifest.
      const paths = include.map((path) => "/dp/" + encodeURIComponent(path) + ".qlf");
      const script = this.#writeSource("/grader", code);
      const limit = 12 * this.options.artifactBytes + MAX_LOAD_REPLY;
      const reply = wire.Build.safeParse(
        decode(
          this.bridge.compileBuild(
            encode([script, compileOnly, include, GRADER_SOURCE, paths]),
            limit,
          ),
        ),
      );
      if (!reply.success) return { ok: false, error: truncate(reply.error.message, MAX_TEXT) };
      const [status] = reply.data;
      if (status === "error") return { ok: false, error: truncate(reply.data[1], MAX_TEXT) };
      const [, tests] = reply.data;
      const size = [GRADER_QLF, ...paths].reduce(
        (n, path) => n + this.module.FS.stat(path).size,
        0,
      );
      if (size > this.options.artifactBytes) {
        return { ok: false, error: "The compiled grader exceeds the artifact limit." };
      }
      return {
        ok: true,
        artifact: this.module.FS.readFile(GRADER_QLF),
        modules: paths.map((path) => this.module.FS.readFile(path)),
        tests,
      };
    } finally {
      this.flush();
    }
  }

  #installGrader({ artifact, modules }: wire.GraderFiles) {
    if (
      !artifact.length ||
      modules.some((part) => !part.length) ||
      graderArtifactSize(artifact, modules) > this.options.artifactBytes
    )
      throw new Error("Invalid SWI-Prolog grader artifact size");
    const paths = modules.map((part, i) => {
      const path = "/dp/include-" + String(i) + ".qlf";
      this.module.FS.writeFile(path, part);
      return path;
    });
    this.module.FS.writeFile(GRADER_QLF, artifact);
    return encode([GRADER_QLF, ...paths]);
  }

  validateGrader(files: wire.GraderFiles): z.infer<typeof wire.GraderValidation> {
    this.#role("grader");
    try {
      const limit = 12 * this.options.artifactBytes + MAX_LOAD_REPLY;
      const reply = wire.Build.parse(
        decode(this.bridge.validateGrader(this.#installGrader(files), limit)),
      );
      return reply[0] === "error"
        ? { ok: false, error: truncate(reply[1], MAX_TEXT) }
        : { ok: true, tests: reply[1] };
    } finally {
      this.flush();
    }
  }

  async runGrader(files: wire.GraderFiles, test: number, host: GraderHost): Promise<GraderRun> {
    this.#role("grader");
    try {
      if (this.#loaded === undefined) {
        this.bridge.loadGraderCases(this.#installGrader(files));
        this.#loaded = files.artifact;
        this.#loadedModules = files.modules;
      } else {
        const same = sameArtifact(this.#loaded, files.artifact);
        if (!same.ok) return same;
        if (
          files.modules.length !== this.#loadedModules.length ||
          this.#loadedModules.some((part, i) => !sameBytes(part, files.modules[i]))
        )
          return { ok: false, error: "The VM already loaded different grader modules." };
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
    if (root === "/grader") writeBuildFile(this.module.FS, path, file.source);
    else this.module.FS.writeFile(path, file.source);
    return path;
  }
}

/** The language module's answer (see `prolog/lib/language.pl`). */
export function answerLanguage(bridge: SwiplBridgeModule, request: LanguageRequest): LanguageReply {
  switch (request.op) {
    // Completions and hovers show the arguments.
    case "signature":
      return { ok: true, value: null };
    case "format":
    case "check":
      return ask([request.op, request.source]);
    default:
      return ask([request.op, request.source, request.line, request.column]);
  }

  function ask(message: unknown): LanguageReply {
    return wire.LanguageReplySchema.parse(
      decode(bridge.answerLanguage(encode(message), MAX_LANGUAGE_REPLY)),
    );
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

function sameBytes(loaded: Uint8Array, requested: Uint8Array | undefined) {
  return (
    loaded.byteLength === requested?.byteLength && loaded.every((byte, i) => byte === requested[i])
  );
}

function sameArtifact(loaded: Uint8Array, requested: Uint8Array): z.infer<typeof wire.Status> {
  return sameBytes(loaded, requested)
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
