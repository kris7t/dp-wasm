import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { defaultBundleUrl } from "../../src/adapter.ts";

/**
 * Popcorn 1.0.2's files, as audited for the sandbox. The cooked bundle
 * copies them unchanged from the hex package (`beam.*` from
 * `priv/static/runtimes/core/`). When upgrading, check again and update:
 *
 * - `beam.wasm`'s imports (`WebAssembly.Module.imports`): file syscalls on
 *   the VM's own MEMFS and TTY, clocks, threads, and Popcorn's callbacks
 *   (`onBeamMessage`, `onError`, `onStdinConsumed`, `onTrackedValueDelete`).
 *   None may reach the network, the host's files or eval: Emscripten's
 *   socket emulation (on `WebSocket`) is linked in, but nothing calls its
 *   `createSocket`.
 * - `index.mjs` evaluates JS only for `run_js` (`jsWithCurrentEnv`, which the
 *   adapter overrides) and in `canEval` (only `Popcorn.init()`, which the
 *   adapter doesn't use); `worker.mjs` and `beam.emu.mjs` not at all.
 * - The messages `worker.mjs` sends (`readWorkerEvent` in `index.mjs`) and
 *   the adapter's `VM_EVENTS`.
 * - Popcorn's private members in `popcorn-api.ts`.
 * - Every thread a VM starts, it starts while booting (see `workerBooted`).
 */
const AUDITED: Record<string, string> = {
  "beam.wasm": "fd0a6643542824427776eac541aa1e4b7c6f75ae3a6eb393af1cf67ea4cfc55d",
  "beam.emu.mjs": "54b3d15821344cb21fba5869d914d0a5d8a75d93b0a635425a008614f5b5e6a3",
  "worker.mjs": "78e5daae525664cae4b0385a151d24c431282df6859600c331664b3fe89039de",
  "index.mjs": "d58661e1c0090112a247ec02227ffce53ea3b32e8c75e61528de723fc6ea43b6",
};

const bundle = fileURLToPath(defaultBundleUrl);

void describe("Popcorn bundle", () => {
  void it(
    "is the one audited for the sandbox",
    { skip: !existsSync(bundle) && "no bundle (npm run build:bundle)" },
    () => {
      for (const [file, sha256] of Object.entries(AUDITED)) {
        const actual = createHash("sha256")
          .update(readFileSync(new URL(file, defaultBundleUrl)))
          .digest("hex");
        assert.equal(actual, sha256, `${file} changed: audit it again (see this test)`);
      }
    },
  );
});
