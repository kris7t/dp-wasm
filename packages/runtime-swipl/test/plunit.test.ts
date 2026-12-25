/**
 * Runs the PlUnit suites in `prolog/test/` on the pinned Wasm engine, each in
 * a fresh VM loading the support libraries from source. Set
 * `DP_PROLOG_SEED=N` to replay a failure reported as `trial(N)`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { prologSources } from "../scripts/prolog-sources.ts";
import { bootOptions, MiB, runtime } from "./vm-harness.ts";

const root = "/dp-test";

function replaySeed(): number | undefined {
  const text = process.env["DP_PROLOG_SEED"];
  if (text === undefined) return undefined;
  const seed = Number(text);
  if (!Number.isSafeInteger(seed)) throw new Error(`DP_PROLOG_SEED is not an integer: ${text}`);
  return seed;
}

async function runSuite(file: string, unit: string): Promise<void> {
  const output: string[] = [];
  const { module } = await runtime.boot(initialize, bootOptions(256 * MiB, output, output));
  for (const { fileName, source } of await prologSources(["lib", "test"])) {
    const path = `${root}/${fileName}`;
    module.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")));
    module.FS.writeFile(path, source);
  }
  const seed = replaySeed();
  const goals = [
    `asserta(user:file_search_path(library, '${root}/lib/grading'))`,
    ...(seed === undefined ? [] : [`create_prolog_flag(dp_prolog_seed, ${String(seed)}, [])`]),
    `consult('${root}/test/${file}')`,
  ];
  for (const goal of goals) {
    assert.equal(module.prolog.call(goal + "."), true, `${goal}\n${output.join("")}`);
  }
  assert.equal(module.prolog.call(`run_tests(${unit}).`), true, output.join(""));
}

void describe("PlUnit suites on SWI-Prolog Wasm", () => {
  void it("term transfer properties", () => runSuite("transfer.pl", "transfer"));
  void it("student session properties", () => runSuite("session.pl", "student_session"));
});
