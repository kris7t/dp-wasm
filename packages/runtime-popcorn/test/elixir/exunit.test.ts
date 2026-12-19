/**
 * Runs the ExUnit files in `elixir/test/` in a Popcorn VM booted from the
 * test bundle (`npm run build:bundle:test`), which adds StreamData and
 * `DpPopcorn.TestRunner` to the runtime. Set `EXUNIT_SEED=N` to replay the
 * seed ExUnit printed.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { installWebWorkerGlobals } from "../../../node/src/web-worker.ts";
import { loadPopcorn } from "../../src/popcorn-api.ts";
import { EMULATOR_ARGS } from "../../src/vm.ts";

const bundleUrl = new URL("../../bundle-test/", import.meta.url);
const tests = new URL("../../elixir/test/", import.meta.url);
const TIMEOUT_MS = 10 * 60_000;

function seedOption(): [string, number][] {
  const text = process.env["EXUNIT_SEED"];
  if (text === undefined) return [];
  const seed = Number(text);
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new Error(`EXUNIT_SEED is not a non-negative integer: ${text}`);
  }
  return [["seed", seed]];
}

void describe(
  "ExUnit on Popcorn",
  {
    skip:
      !existsSync(fileURLToPath(new URL("index.mjs", bundleUrl))) &&
      "no test bundle (npm run build:bundle:test)",
  },
  () => {
    void it("passes the transfer, session and assertion tests", async () => {
      installWebWorkerGlobals();
      const names = (await readdir(tests)).filter((name) => name.endsWith("_test.exs")).sort();
      const files = await Promise.all(
        names.map(async (name) => [`test/${name}`, await readFile(new URL(name, tests), "utf8")]),
      );
      // ExUnit's report goes straight to this process's output.
      const errors: string[] = [];
      const Popcorn = await loadPopcorn(bundleUrl);
      const popcorn = new Popcorn({
        onStdout: (chunk) => {
          process.stdout.write(chunk);
        },
        onStderr: (chunk) => {
          process.stderr.write(chunk);
        },
        onError: (event) => {
          errors.push(`${event.kind}: ${JSON.stringify(event.data)}`);
        },
        beam: { maxMemory: { desktop: "1024M", mobile: "1024M" }, emulatorArgs: EMULATOR_ARGS },
      });
      try {
        await popcorn.boot();
        const reply = await popcorn.tryCall("dp_test_runner", ["run", files, seedOption()], {
          timeoutMs: TIMEOUT_MS,
        });
        assert.ok(reply.ok, `${reply.ok ? "" : String(reply.error.message)}\n${errors.join("\n")}`);
        const summary = reply.data as { total: number; failures: number };
        assert.ok(summary.total > 0, "ExUnit ran no tests");
        assert.equal(summary.failures, 0, "ExUnit reported failures (see its output)");
      } finally {
        popcorn.deinit();
      }
    });
  },
);
