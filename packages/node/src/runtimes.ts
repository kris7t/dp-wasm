import type { RuntimeInfo } from "@dp-wasm/core";
import { POPCORN_RUNTIME } from "@dp-wasm/runtime-popcorn";
import { SWIPL_RUNTIME } from "@dp-wasm/runtime-swipl";

/** The runtimes host processes run (see `host-process.ts`). */
export const RUNTIMES: readonly RuntimeInfo[] = [POPCORN_RUNTIME, SWIPL_RUNTIME];
