import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";

import { SwiplWasm } from "@dp-wasm/runtime-swipl";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

const loader = new URL(import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));
const patchedWasm = new URL("../dist/swipl-web.wasm", import.meta.url);
const lib = new URL("../prolog/lib/", import.meta.url);
const MiB = 1024 * 1024;
const page = 64 * 1024;

void describe("SWI-Prolog Wasm", () => {
  let wasm: Uint8Array;
  let data: Uint8Array;
  let runtime: SwiplWasm;

  before(async () => {
    [wasm, data] = await Promise.all([
      readFile(patchedWasm),
      readFile(new URL("swipl-web.data", loader)),
    ]);
    runtime = await SwiplWasm.compile(wasm, data);
  });

  void it("pins the loader alongside the checked Wasm and library image", async () => {
    // On upgrades, review the Wasm import-to-JS map, especially EM_ASM,
    // eval, exits, the filesystem backends, and auto-loading of assets.
    const hash = createHash("sha256")
      .update(await readFile(loader))
      .digest("hex");
    assert.equal(hash, "07050d7aa315678cb5f50bd5ff06cf55a84fc9c34f588328a1ac4c95b91b8e17");
  });

  void it("rejects the upstream binary and damaged build assets", async () => {
    const upstream = await readFile(new URL("swipl-web.wasm", loader));
    await assert.rejects(SwiplWasm.compile(upstream, data), /swipl-web\.wasm/);
    await assert.rejects(SwiplWasm.compile(wasm.subarray(1), data), /swipl-web\.wasm/);
    await assert.rejects(SwiplWasm.compile(wasm, data.subarray(1)), /swipl-web\.data/);
  });

  void it("links each instance to its own host-capped memory and filesystem", async () => {
    const first = await runtime.boot(initialize, bootOptions(32 * MiB));
    const second = await runtime.boot(initialize, bootOptions(64 * MiB));
    first.module.FS.writeFile("/local.pl", "first.");
    assert.equal(first.module.FS.analyzePath("/local.pl").exists, true);
    assert.equal(second.module.FS.analyzePath("/local.pl").exists, false);

    for (const [memory, maxBytes] of [
      [first.memory, 32 * MiB],
      [second.memory, 64 * MiB],
    ] as const) {
      memory.grow((maxBytes - memory.buffer.byteLength) / page);
      assert.equal(memory.buffer.byteLength, maxBytes);
      assert.throws(() => memory.grow(1), RangeError);
    }

    await assert.rejects(runtime.boot(initialize, bootOptions(32 * MiB + 1)), RangeError);
  });

  void it("compiles a grader and checks its captured CLP(FD) oracle data in another instance", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const options = bootOptions(64 * MiB, stdout, stderr);
    const { module: build } = await runtime.boot(initialize, options);
    build.FS.mkdir("/dp");
    for (const name of ["grader.pl", "grader_compiler.pl"]) {
      build.FS.writeFile("/dp/" + name, await readFile(new URL(name, lib)));
    }
    build.FS.writeFile(
      "/reference.pl",
      [
        ":- module(reference, [expected/1]).",
        ":- use_module(library(clpfd)).",
        "expected(Domain) :- X in 1..5, X #> 2, fd_dom(X, Domain).",
      ].join("\n"),
    );
    build.FS.writeFile(
      "/grader.pl",
      [
        ":- use_module(library(grader)).",
        "test(domain, [prepare(reference:expected(Expected)), true(Actual == Expected)]) :-",
        "    Actual = '..'(3, 5).",
      ].join("\n"),
    );

    assert.equal(
      build.prolog.call(
        "asserta(user:file_search_path(library, '/dp'))," +
          "use_module('/dp/grader_compiler.pl')," +
          "compile_tests('/grader.pl', ['/reference.pl'], [], [Plan], Cases)," +
          'get_dict(name, Plan, "domain"),' +
          "setup_call_cleanup(open('/cases.pl', write, S), write_cases(S, Cases), close(S)).",
      ),
      true,
      stderr.join("\n"),
    );

    const cases = build.FS.readFile("/cases.pl");
    const { module: run } = await runtime.boot(initialize, options);
    run.FS.writeFile("/cases.pl", cases);
    assert.equal(
      run.prolog.call(
        "setup_call_cleanup(open('/cases.pl', read, S), read_term(S, Cases, []), close(S))," +
          "\\+ current_module(reference)," +
          "Cases = [compiled_case(_, _, Module:Goal, true(Check), _)]," +
          "call(Module:Goal), call(Module:Check), write(ok), flush_output.",
      ),
      true,
      stderr.join("\n"),
    );
    assert.deepEqual(stdout, ["ok"]);
    assert.deepEqual(stderr, []);
  });
});

function bootOptions(memoryBytes: number, stdout: string[] = [], stderr: string[] = []) {
  return {
    memoryBytes,
    stdout: (text: string) => {
      stdout.push(text);
    },
    stderr: (text: string) => {
      stderr.push(text);
    },
  };
}
