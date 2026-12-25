export { callSwiplStudent, runSwiplGrader, type SwiplBridgeResult } from "./bridge.ts";
export type { SwiplBridgeModule } from "./foreign-bridge.ts";
export { gradeSwiplCase } from "./grader-cases.ts";
export { SwiplWasm, type SwiplBootOptions, type SwiplFactory, verifySwiplEngine } from "./wasm.ts";
export { SwiplRuntime, SWIPL_RUNTIME, type SwiplRuntimeOptions } from "./adapter.ts";
export { bootSwiplLanguage, type SwiplLanguageOptions } from "./language.ts";
export { answerLanguage, serveSwiplWorker } from "./worker.ts";
export type { SwiplWorkerAssets } from "./worker-protocol.ts";
