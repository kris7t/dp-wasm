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

type AsmConst = (code: number, signature: number, args: number) => void;

export interface SwiplBootOptions {
  readonly memoryBytes: number;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Options passed to the trusted Emscripten factory from the pinned package. */
export interface SwiplFactoryOptions {
  readonly arguments: string[];
  readonly thisProgram: string;
  readonly stdin: () => null;
  readonly print: (line: string) => void;
  readonly printErr: (line: string) => void;
  readonly on_output: (text: string, stream: "stdout" | "stderr") => void;
  readonly getPreloadedPackage: () => ArrayBuffer;
  readonly instantiateWasm: (
    imports: WebAssembly.Imports,
    ready: (instance: WebAssembly.Instance) => void,
  ) => WebAssembly.Exports;
}

export type SwiplFactory<T> = (options: SwiplFactoryOptions) => Promise<T>;

/** Compiled SWI-Prolog and its library image, reusable across VM boots. */
export class SwiplWasm {
  readonly #compiled: WebAssembly.Module;
  readonly #data: Uint8Array<ArrayBuffer>;

  private constructor(compiled: WebAssembly.Module, data: Uint8Array<ArrayBuffer>) {
    this.#compiled = compiled;
    this.#data = data;
  }

  static async compile(wasm: Uint8Array, data: Uint8Array): Promise<SwiplWasm> {
    const wasmCopy = Uint8Array.from(wasm);
    const dataCopy = Uint8Array.from(data);
    await Promise.all([
      verifyAsset(wasmCopy, PATCHED_WASM_SHA256, "swipl-web.wasm"),
      verifyAsset(dataCopy, DATA_SHA256, "swipl-web.data"),
    ]);
    const compiled = await WebAssembly.compile(wasmCopy);
    return new SwiplWasm(compiled, dataCopy);
  }

  /**
   * Start a VM in the current realm. Use for trusted code until a worker
   * adapter provides deadlines, output limits, and teardown.
   */
  async boot<T>(initialize: SwiplFactory<T>, options: SwiplBootOptions) {
    const maximum = options.memoryBytes / WASM_PAGE_BYTES;
    if (!Number.isInteger(maximum) || maximum < MIN_PAGES || maximum > MAX_PAGES) {
      throw new RangeError("SWI-Prolog memory must be a whole number of pages within its limits");
    }

    const memory = new WebAssembly.Memory({ initial: MIN_PAGES, maximum });
    const module = await initialize({
      arguments: ["-q", "-f", "none"],
      thisProgram: "/swipl",
      stdin: () => null,
      print: options.stdout,
      printErr: options.stderr,
      on_output: (text, stream) => {
        const output = stream === "stderr" ? options.stderr : options.stdout;
        output(text);
      },
      getPreloadedPackage: () => this.#data.slice().buffer,
      instantiateWasm: (imports, ready) => {
        const functions = imports["a"];
        const asmConst = functions?.["f"] as AsmConst | undefined;
        if (typeof asmConst !== "function") throw new Error("Missing SWI-Prolog flush dispatcher");
        const instance = new WebAssembly.Instance(this.#compiled, {
          // In this release a, p and q provide exit, EM_ASM and eval.
          // The integer EM_ASM dispatcher f is needed for stdout/stderr flush.
          a: {
            ...functions,
            a: rejectImport,
            f: (code: number, signature: number, args: number) =>
              flush(asmConst, memory, code, signature, args),
            p: rejectImport,
            q: rejectImport,
          },
          [MEMORY_IMPORT_MODULE]: { [MEMORY_IMPORT_NAME]: memory },
        });
        ready(instance);
        return instance.exports;
      },
    });
    return { module, memory, bridge: foreignBridge(module, memory) };
  }
}

function flush(
  dispatch: AsmConst,
  memory: WebAssembly.Memory,
  code: number,
  signature: number,
  args: number,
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
  dispatch(FLUSH_STD_STREAM, signature, args);
  return 0;
}

function rejectImport(): never {
  throw new Error("SWI-Prolog called a disabled Wasm import");
}

async function verifyAsset(
  bytes: Uint8Array<ArrayBuffer>,
  expected: string,
  fileName: string,
): Promise<void> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== expected) throw new Error(`unrecognized SWI-Prolog asset ${fileName}`);
}
