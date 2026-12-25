/** Fixed SWI-Prolog entry points for the in-memory bridge. */
export interface SwiplBridgeModule {
  answerLanguage(request: Uint8Array, limit: number): Uint8Array;
  compileBuild(input: Uint8Array, limit: number): Uint8Array;
  compileSubmission(path: Uint8Array, limit: number): Uint8Array;
  loadSubmission(input: Uint8Array, limit: number): Uint8Array;
  finishStudentSession(): void;
  validateGrader(paths: Uint8Array, limit: number): Uint8Array;
  loadGraderCases(paths: Uint8Array): void;
  startGraderCase(input: Uint8Array): void;
  firstGraderEvent(limit: number): Uint8Array;
  resumeGrader(reply: Uint8Array, limit: number): Uint8Array;
  stopGrader(): void;
  stepStudent(request: Uint8Array, limit: number): Uint8Array;
}

export class SwiplBridgeMessageLimitError extends Error {}

class SwiplBridgeExceptionError extends Error {}

// SWI-Prolog.h constants for the pinned wasm32 build.
const PL_Q_NODEBUG = 4;
const PL_Q_CATCH_EXCEPTION = 8;
/** `halt` throws, and so cleans up, instead of exiting at once. */
const PL_Q_EXCEPT_HALT = 128;
const PL_STRING = 6;
const CVT_STRING = 2;
const REP_UTF8 = 0x100000;
const RESULT_POINTERS_BYTES = 8; // wasm32 size_t and char *.

const numericExports = [
  "_malloc",
  "_free",
  "_PL_open_foreign_frame",
  "_PL_close_foreign_frame",
  "_PL_new_term_refs",
  "_PL_put_chars",
  "_PL_open_query",
  "_PL_next_solution",
  "_PL_exception",
  "_PL_close_query",
  "_PL_cut_query",
  "_PL_clear_exception",
  "_PL_get_nchars",
] as const;
type PredicateLookup = (name: string, arity: number, module: string) => number;
type VoidExport = "_free" | "_PL_close_foreign_frame" | "_PL_clear_exception";
type NativeCommand = (...args: number[]) => void;
type NativeCall = (...args: number[]) => number;
type NativeApi = {
  [Name in (typeof numericExports)[number]]: Name extends VoidExport ? NativeCommand : NativeCall;
} & {
  cwrap(name: string, result: "number", args: string[]): PredicateLookup;
};

/** Use the pinned Emscripten exports with explicit Prolog strings and lengths. */
export function foreignBridge(instance: unknown, memory: WebAssembly.Memory): SwiplBridgeModule {
  const api = nativeApi(instance);
  const predicate = api.cwrap("PL_predicate", "number", ["string", "number", "string"]);

  function invoke<T>(
    module: string,
    name: string,
    input: Uint8Array | undefined,
    hasOutput: boolean,
    read: (term: number, scratch: number) => T,
  ): T {
    const frame = api._PL_open_foreign_frame();
    let scratch = 0;
    try {
      scratch = api._malloc(RESULT_POINTERS_BYTES + (input?.byteLength ?? 0));
      if (scratch === 0) throw new Error("SWI-Prolog bridge could not allocate memory");
      const inputs = input === undefined ? 0 : 1;
      const arity = inputs + Number(hasOutput);
      const terms = arity === 0 ? 0 : api._PL_new_term_refs(arity);
      if (arity !== 0 && terms === 0) throw new Error("SWI-Prolog bridge could not allocate terms");
      if (input !== undefined) {
        const address = scratch + RESULT_POINTERS_BYTES;
        new Uint8Array(memory.buffer, address, input.byteLength).set(input);
        if (api._PL_put_chars(terms, PL_STRING | REP_UTF8, input.byteLength, address) === 0) {
          api._PL_clear_exception();
          throw new Error("SWI-Prolog bridge could not read its UTF-8 input");
        }
      }

      const query = api._PL_open_query(
        0,
        PL_Q_NODEBUG | PL_Q_CATCH_EXCEPTION | PL_Q_EXCEPT_HALT,
        predicate(name, arity, module),
        terms,
      );
      if (query === 0) throw new Error("SWI-Prolog bridge could not open a query");
      let solved = false;
      let cleanupFailed = false;
      let output: T;
      try {
        solved = api._PL_next_solution(query) !== 0;
        if (!solved) {
          const goal = `SWI-Prolog bridge ${module}:${name}/${String(arity)}`;
          if (api._PL_exception(query) === 0) throw new Error(`${goal} failed`);
          throw new SwiplBridgeExceptionError(`${goal} threw an exception`);
        }
        output = read(terms + inputs, scratch);
      } finally {
        if (solved) {
          cleanupFailed = api._PL_cut_query(query) === 0;
          if (cleanupFailed) api._PL_clear_exception();
        } else {
          api._PL_close_query(query);
        }
      }
      if (cleanupFailed) throw new Error("SWI-Prolog bridge query cleanup failed");
      return output;
    } finally {
      api._free(scratch);
      api._PL_close_foreign_frame(frame);
    }
  }

  function exchange(
    module: string,
    name: string,
    input: Uint8Array | undefined,
    limit: number,
  ): Uint8Array {
    return invoke(module, name, input, true, (term, scratch) => {
      if (api._PL_get_nchars(term, scratch, scratch + 4, CVT_STRING | REP_UTF8) === 0) {
        throw new Error("SWI-Prolog bridge returned a value other than a string");
      }
      // Take a fresh view after the call, which may have grown Wasm memory.
      // The buffer returned by SWI is borrowed until the next foreign call.
      const buffer = memory.buffer;
      const result = new DataView(buffer, scratch, RESULT_POINTERS_BYTES);
      const length = result.getUint32(0, true);
      if (length > limit)
        throw new SwiplBridgeMessageLimitError("SWI-Prolog bridge message exceeds its limit");
      const address = result.getUint32(4, true);
      return new Uint8Array(buffer, address, length).slice();
    });
  }

  /** The submission may halt: the reply is then kept for a second query. */
  function compileSubmission(path: Uint8Array, limit: number): Uint8Array {
    try {
      return exchange("dp_swipl_student", "compile_submission", path, limit);
    } catch (error) {
      if (!(error instanceof SwiplBridgeExceptionError)) throw error;
      try {
        return exchange("dp_swipl_student", "halted_reply", undefined, limit);
      } catch {
        throw error;
      }
    }
  }

  function command(module: string, name: string, input?: Uint8Array): void {
    invoke(module, name, input, false, () => undefined);
  }

  return {
    answerLanguage: (request, limit) => exchange("dp_swipl_language", "answer", request, limit),
    compileBuild: (input, limit) =>
      exchange("dp_prolog_grader_compiler", "compile_build", input, limit),
    compileSubmission,
    loadSubmission: (input, limit) => exchange("dp_swipl_student", "load_qlf", input, limit),
    finishStudentSession: () => {
      command("dp_swipl_student", "finish_session");
    },
    validateGrader: (paths, limit) =>
      exchange("dp_swipl_grader_validator", "validate_artifact", paths, limit),
    loadGraderCases: (paths) => {
      command("dp_swipl_cases", "load_cases", paths);
    },
    startGraderCase: (input) => {
      command("dp_swipl_cases", "start_case", input);
    },
    firstGraderEvent: (limit) => exchange("dp_swipl_grader", "first", undefined, limit),
    resumeGrader: (reply, limit) => exchange("dp_swipl_grader", "resume", reply, limit),
    stopGrader: () => {
      command("dp_swipl_grader", "stop");
    },
    stepStudent: (request, limit) => exchange("dp_swipl_student", "step", request, limit),
  };
}

function nativeApi(instance: unknown): NativeApi {
  if (typeof instance !== "object" || instance === null) {
    throw new Error("SWI-Prolog bridge requires the Emscripten module");
  }
  const exports = instance as Record<string, unknown>;
  for (const name of [...numericExports, "cwrap"]) {
    if (typeof exports[name] !== "function") throw new Error(`Missing SWI-Prolog export ${name}`);
  }
  return exports as NativeApi;
}
