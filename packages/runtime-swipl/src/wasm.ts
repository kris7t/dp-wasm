import {
  DATA_SHA256,
  MAX_PAGES,
  MEMORY_IMPORT_MODULE,
  MEMORY_IMPORT_NAME,
  MIN_PAGES,
  PATCHED_WASM_SHA256,
  WASM_PAGE_BYTES,
} from "./assets.ts";
import { foreignBridge } from "./foreign-bridge.ts";

const FLUSH_STD_STREAM = 480998;

/**
 * SWI-Prolog's `library(wasm)` fetches source files that don't exist from
 * the page's URL, with imports that are disabled here, so that a wrong file
 * name would end the VM. Without its hooks, that is an error as elsewhere.
 */
const REMOVE_FETCH_HOOKS = [
  "clause(user:prolog_load_file(_, _), wasm:_, Load), erase(Load)",
  "clause(system:term_expansion((:- include(_)), _), wasm:_, Include), erase(Include).",
].join(", ");

export interface SwiplBootOptions {
  readonly memoryBytes: number;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The next byte of standard input, or `null` at its end, as it always is by default. */
  readonly stdin?: () => number | null;
}

/** Options passed to the trusted Emscripten factory from the pinned package. */
export interface SwiplFactoryOptions {
  readonly arguments: string[];
  readonly thisProgram: string;
  readonly stdin: () => number | null;
  readonly print: (line: string) => void;
  readonly printErr: (line: string) => void;
  readonly stdout: (byte: number) => void;
  readonly stderr: (byte: number) => void;
  readonly getPreloadedPackage: () => ArrayBuffer;
  readonly instantiateWasm: (
    imports: WebAssembly.Imports,
    ready: (instance: WebAssembly.Instance) => void,
  ) => WebAssembly.Exports;
}

export type SwiplFactory<T> = (options: SwiplFactoryOptions) => Promise<T>;

export interface SwiplWorkerModule {
  readonly FS: {
    mkdirTree(path: string): void;
    stat(path: string): { size: number };
    utime(path: string, atime: number, mtime: number): void;
    readFile(path: string): Uint8Array;
    writeFile(path: string, value: string | Uint8Array): void;
  };
  readonly prolog: { call(goal: string): unknown };
}

/** Compiled SWI-Prolog and its library image, reusable across VM boots. */
export class SwiplWasm {
  readonly #compiled: WebAssembly.Module;
  readonly #data: Uint8Array<ArrayBuffer>;

  private constructor(compiled: WebAssembly.Module, data: Uint8Array<ArrayBuffer>) {
    this.#compiled = compiled;
    this.#data = data;
  }

  /**
   * Compiles the engine, which whoever loads it has checked with
   * `verifySwiplEngine`: a VM's worker may have no `crypto.subtle` (a
   * browser's `blob:` worker under an opaque origin isn't a secure context).
   */
  static async compile(wasm: Uint8Array, data: Uint8Array): Promise<SwiplWasm> {
    const compiled = await WebAssembly.compile(Uint8Array.from(wasm));
    return new SwiplWasm(compiled, Uint8Array.from(data));
  }

  /**
   * Start a VM in the current realm. Use for trusted code until a worker
   * adapter provides deadlines, output limits, and teardown.
   */
  async boot<T extends Pick<SwiplWorkerModule, "prolog">>(
    initialize: SwiplFactory<T>,
    options: SwiplBootOptions,
  ) {
    const maximum = options.memoryBytes / WASM_PAGE_BYTES;
    if (!Number.isInteger(maximum) || maximum < MIN_PAGES || maximum > MAX_PAGES) {
      throw new RangeError("SWI-Prolog memory must be a whole number of pages within its limits");
    }

    const memory = new WebAssembly.Memory({ initial: MIN_PAGES, maximum });
    const stdout = bufferedOutput(options.stdout);
    const stderr = bufferedOutput(options.stderr);
    const module = await initialize({
      arguments: ["-q", "-f", "none"],
      thisProgram: "/swipl",
      stdin: options.stdin ?? (() => null),
      print: options.stdout,
      printErr: options.stderr,
      stdout: stdout.write,
      stderr: stderr.write,
      getPreloadedPackage: () => this.#data.slice().buffer,
      instantiateWasm: (imports, ready) => {
        const functions = imports["a"];
        const instance = new WebAssembly.Instance(this.#compiled, {
          // In this release a, p and q provide exit, EM_ASM and eval.
          // The integer EM_ASM dispatcher f is needed for stdout/stderr flush.
          a: {
            ...functions,
            a: rejectImport,
            f: (code: number, signature: number, args: number) =>
              flush(memory, code, signature, args, stdout.flush, stderr.flush),
            p: rejectImport,
            q: rejectImport,
          },
          [MEMORY_IMPORT_MODULE]: { [MEMORY_IMPORT_NAME]: memory },
        });
        ready(instance);
        return instance.exports;
      },
    });
    if (module.prolog.call(REMOVE_FETCH_HOOKS) !== true) {
      throw new Error("SWI-Prolog's hooks to fetch source files aren't as expected");
    }
    return {
      module,
      memory,
      bridge: foreignBridge(module, memory),
      flushOutput: () => {
        stdout.flush();
        stderr.flush();
      },
    };
  }
}

function flush(
  memory: WebAssembly.Memory,
  code: number,
  signature: number,
  args: number,
  stdout: () => void,
  stderr: () => void,
): number {
  const bytes = new Uint8Array(memory.buffer);
  if (
    code !== FLUSH_STD_STREAM ||
    bytes[signature] !== 105 || // "i\0": one integer argument.
    bytes[signature + 1] !== 0 ||
    args < 0 ||
    args % 4 !== 0 ||
    args > bytes.length - 4
  ) {
    rejectImport();
  }
  const stream = new DataView(memory.buffer).getInt32(args, true);
  if (stream === 1) stdout();
  if (stream === 2) stderr();
  return 0;
}

function bufferedOutput(emit: (text: string) => void) {
  const bytes = new Uint8Array(4096);
  const decoder = new TextDecoder();
  let length = 0;
  const flush = () => {
    const text = decoder.decode(bytes.subarray(0, length), { stream: true });
    length = 0;
    if (text !== "") emit(text);
  };
  return {
    flush,
    write: (byte: number) => {
      bytes[length++] = byte;
      if (byte === 10 || length === bytes.length) flush();
    },
  };
}

function rejectImport(): never {
  throw new Error("SWI-Prolog called a disabled Wasm import");
}

/**
 * Checks that these are the engine's pinned, prepared files (`npm run
 * build:swipl`): the patched `swipl-web.wasm`, which imports its memory, and
 * `swipl-web.data`.
 */
export async function verifySwiplEngine(wasm: Uint8Array, data: Uint8Array): Promise<void> {
  await Promise.all([
    verifyAsset(wasm, PATCHED_WASM_SHA256, "swipl-web.wasm"),
    verifyAsset(data, DATA_SHA256, "swipl-web.data"),
  ]);
}

async function verifyAsset(bytes: Uint8Array, expected: string, fileName: string): Promise<void> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== expected) throw new Error(`unrecognized SWI-Prolog asset ${fileName}`);
}
