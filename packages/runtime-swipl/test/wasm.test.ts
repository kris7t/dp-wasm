import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";

import { callSwiplStudent, runSwiplGrader, SwiplWasm } from "@dp-wasm/runtime-swipl";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

const loader = new URL(import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));
const patchedWasm = new URL("../dist/swipl-web.wasm", import.meta.url);
const lib = new URL("../prolog/lib/", import.meta.url);
const MiB = 1024 * 1024;
const page = 64 * 1024;
const payloadBytes = 64 * 1024;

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
    await installLibrary(build);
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
        "    student_call(actual(Actual)).",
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
    const [{ module: run }, { module: student }] = await Promise.all([
      runtime.boot(initialize, options),
      runtime.boot(initialize, options),
    ]);
    await Promise.all([installLibrary(run), installLibrary(student)]);
    student.FS.writeFile(
      "/submission.pl",
      [":- use_module(library(clpfd)).", "actual(Domain) :- X in 3..5, fd_dom(X, Domain)."].join(
        "\n",
      ),
    );
    assert.equal(
      student.prolog.call(
        "use_module('/dp/student_bridge.pl'), dp_swipl_student:load_submission('/submission.pl').",
      ),
      true,
      stderr.join("\n"),
    );
    run.FS.writeFile("/cases.pl", cases);
    assert.equal(
      run.prolog.call(
        "setup_call_cleanup(open('/cases.pl', read, S), read_term(S, Cases, []), close(S))," +
          "\\+ current_module(reference)," +
          "Cases = [compiled_case(_, _, Module:Goal, true(Check), _)]," +
          "Module:use_module('/dp/grader.pl')," +
          "dp_swipl_grader:start((call(Module:Goal), call(Module:Check), write(ok), flush_output)).",
      ),
      true,
      stderr.join("\n"),
    );
    assert.deepEqual(
      await runSwiplGrader(
        run,
        (request) => Promise.resolve(callSwiplStudent(student, request, payloadBytes)),
        payloadBytes,
      ),
      ["passed"],
      stderr.join("\n"),
    );
    assert.deepEqual(stdout, ["ok"]);
    assert.deepEqual(stderr, []);
  });

  void it("preserves student choice points, cut cleanup, and binding identity", async () => {
    const { grader, student, callStudent } = await bridgeInstances(runtime);

    for (const [name, status] of [
      ["det", "passed"],
      ["qualified", "passed"],
      ["first_answer_only", "nondeterministic"],
      ["all", "passed"],
      ["alias", "passed"],
      ["ignored", "passed"],
      ["cut", "passed"],
      ["exhausted", "failed"],
      ["throws", "passed"],
      ["handler", "passed"],
      ["attributed", "passed"],
      ["ignored_attributed", "passed"],
    ] as const) {
      assert.equal(grader.prolog.call("dp_swipl_grader:start(cases:" + name + ")."), true);
      assert.deepEqual(await runSwiplGrader(grader, callStudent, payloadBytes), [status], name);
      assert.equal(student.prolog.call("\\+ dp_swipl_student:cursor(_, _)."), true, name);
    }
  });

  void it("restores known names, retains unknown names as text and round-trips reserved terms", async () => {
    const { grader, callStudent } = await bridgeInstances(runtime);
    assert.equal(grader.prolog.call("dp_swipl_grader:start(cases:terms)."), true);
    assert.deepEqual(await runSwiplGrader(grader, callStudent, payloadBytes), ["passed"]);
  });

  void it("rejects malformed, oversized and misrouted replies before decoding them in Prolog", async () => {
    const { grader } = await bridgeInstances(runtime);
    const encoder = new TextEncoder();
    for (const [reply, expected] of [
      [
        '["answer",0,"last",[["atom",{"dp_untrusted_json_key":"x"}]]]',
        /invalid SWI-Prolog student reply/,
      ],
      ['["answer",1,"last",[["nil"]]]', /reply does not match/],
      ['["answer",0,"last",[["nil"]]]', /wrong number of bindings/],
      ['["answer",0,"last",[["compound","x",1]]]', /invalid SWI-Prolog student reply/],
      [" ".repeat(payloadBytes + 1), /student reply exceeds its limit/],
    ] as const) {
      assert.equal(grader.prolog.call("dp_swipl_grader:start(cases:det)."), true);
      let requests = 0;
      const callStudent = () =>
        Promise.resolve(encoder.encode(requests++ === 0 ? '["opened",0]' : reply));
      await assert.rejects(runSwiplGrader(grader, callStudent, payloadBytes), expected);
      assert.equal(grader.prolog.call("\\+ dp_swipl_grader:running_engine(_)."), true);
    }
    assert.equal(
      grader.prolog.call(
        '\\+ (current_atom(A), atom_string(A, Text), Text == "dp_untrusted_json_key").',
      ),
      true,
    );
  });
});

async function bridgeInstances(runtime: SwiplWasm) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const options = bootOptions(64 * MiB, stdout, stderr);
  const [{ module: grader }, { module: student }] = await Promise.all([
    runtime.boot(initialize, options),
    runtime.boot(initialize, options),
  ]);
  await Promise.all([installLibrary(grader), installLibrary(student)]);
  student.FS.writeFile(
    "/solution.pl",
    [
      ":- module(solution, []).",
      ":- use_module(library(clpfd)).",
      ":- dynamic cleaned/0.",
      "one(42).",
      "tricky(ok).",
      "tricky(_) :- fail.",
      "choices(1).",
      "choices(2).",
      "alias(X, X).",
      "watched(X) :- setup_call_cleanup(true, choices(X), assertz(cleaned)).",
      "raises :- throw(dp_test_exception(3)).",
      "attributed(X) :- X in 1..5.",
      "terms(dp_test_atom, dp_test_functor(1, a), dp_test_new_atom, dp_test_functor(7),",
      "      '$dp_unknown_atom'(\"collision\")).",
      "term_roundtrip(dp_test_new_atom, dp_test_functor(7), '$dp_unknown_atom'(\"collision\")).",
    ].join("\n"),
  );
  assert.equal(
    student.prolog.call(
      "use_module('/dp/student_bridge.pl'), dp_swipl_student:load_submission('/solution.pl').",
    ),
    true,
    stderr.join("\n"),
  );

  grader.FS.writeFile(
    "/cases.pl",
    [
      ":- module(cases, []).",
      ":- use_module('/dp/grader.pl').",
      "det :- student_call(one(X)), X == 42.",
      "qualified :- student_call(solution:one(X)), X == 42.",
      "first_answer_only :- student_call(tricky(X)), X == ok.",
      "all :- findall(X, student_call(choices(X)), Xs), Xs == [1, 2].",
      "alias :- student_call(alias(X, Y)), var(X), X == Y.",
      "ignored :- student_call(alias(X, Y), [ignore(Y)]), var(X), var(Y), X \\== Y.",
      "cut :- once(student_call(watched(X))), X == 1, student_call(cleaned).",
      "exhausted :- student_call(fail).",
      "throws :- catch(student_call(raises), dp_test_exception(3), true).",
      "handler :- student_call(raises, [on_exception(check_exception(Value))]), Value == 3.",
      "check_exception(Value, dp_test_exception(Value)).",
      "attributed :- catch(student_call(attributed(_)), error(student_term_transfer, _), true).",
      "ignored_attributed :- student_call(attributed(X), [ignore(X)]), var(X).",
      "terms :- student_call(terms(A, B, C, D, E)),",
      "         A == dp_test_atom, B == dp_test_functor(1, a),",
      "         C == '$dp_unknown_atom'(\"dp_test_new_atom\"),",
      "         D == '$dp_unknown_functor'(\"dp_test_functor\", [7]),",
      '         E == \'$dp_escaped_term\'("$dp_unknown_atom", ["collision"]),',
      '         \\+ (current_atom(Atom), atom_string(Atom, Text), Text == "dp_test_new_atom"),',
      "         student_call(term_roundtrip(C, D, E)).",
    ].join("\n"),
  );
  assert.equal(grader.prolog.call("use_module('/cases.pl')."), true, stderr.join("\n"));
  return {
    student,
    grader,
    callStudent: (request: Uint8Array) =>
      Promise.resolve(callSwiplStudent(student, request, payloadBytes)),
  };
}

async function installLibrary(module: initialize.SWIPLModule): Promise<void> {
  module.FS.mkdir("/dp");
  for (const name of await readdir(lib)) {
    if (name.endsWith(".pl"))
      module.FS.writeFile("/dp/" + name, await readFile(new URL(name, lib)));
  }
}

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
