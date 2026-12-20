export { callSwiplStudent, runSwiplGrader, type SwiplBridgeResult } from "./bridge.ts";
export type { SwiplBridgeModule } from "./foreign-bridge.ts";
export { gradeSwiplCase } from "./grader-cases.ts";
export { SwiplWasm, type SwiplBootOptions, type SwiplFactory, verifySwiplEngine } from "./wasm.ts";
export { SwiplRuntime, SWIPL_RUNTIME, type SwiplRuntimeOptions } from "./adapter.ts";
export { serveSwiplWorker } from "./worker.ts";
export type { SwiplWorkerAssets } from "./worker-protocol.ts";
