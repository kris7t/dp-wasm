import assert from "node:assert/strict";
import { describe, it } from "node:test";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { callSwiplStudent, gradeSwiplCase } from "@dp-wasm/runtime-swipl";
import {
  assertQlfSources,
  bootOptions,
  compileCases,
  installCases,
  installLibrary,
  loadCases,
  MiB,
  payloadBytes,
  runtime,
  testHost,
  verdict,
} from "./wasm-fixtures.ts";

void describe("SWI-Prolog Wasm grader compilation", () => {
  void it("compiles a grader and checks its captured CLP(FD) oracle data in another instance", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const options = bootOptions(64 * MiB, stdout, stderr);
    const { module: build, bridge: compiler } = await runtime.boot(initialize, options);
    await installLibrary(build);
    build.FS.writeFile(
      "/reference.pl",
      [
        ":- module(reference, [expected/1]).",
        ":- use_module(library(clpfd)).",
        ":- multifile user:term_expansion/2.",
        "user:term_expansion(runtime_context(Contexts), [runtime_context(Contexts), build_only_rule(secret)]) :-",
        "    prolog_load_context(module, dp_swipl_compiled_grader).",
        "expected(Domain) :- X in 1..5, X #> 2, fd_dom(X, Domain).",
      ].join("\n"),
    );
    build.FS.writeFile("/build_helper.pl", "build_expected(Domain) :- reference:expected(Domain).");
    build.FS.writeFile(
      "/check.pl",
      [
        ":- module(check, [same_domain/2]).",
        "same_domain(Actual, Expected) :- Actual == Expected.",
      ].join("\n"),
    );
    build.FS.writeFile(
      "/helpers.pl",
      [
        ":- module(helpers, [read_domain/1]).",
        ":- use_module(library(grader)).",
        ":- reexport('./check.pl', [same_domain/2 as equal_domain]).",
        ":- initialization(reference:expected(_), now).",
        "read_domain(Actual) :- student_call(actual(Actual)), write(ok), flush_output.",
      ].join("\n"),
    );
    build.FS.writeFile(
      "/grader.pl",
      [
        ":- use_module(library(grader)).",
        ":- use_module('./helpers.pl', [read_domain/1 as get_domain, equal_domain/2]).",
        "actual_domain(Actual) :- get_domain(Actual).",
        "test(domain, [prepare(build_expected(Expected)), true(equal_domain(Actual, Expected))]) :-",
        "    actual_domain(Actual).",
      ].join("\n"),
    );

    const cases = compileCases(
      build,
      compiler,
      "/grader.pl",
      ["/reference.pl", "/build_helper.pl"],
      ["/helpers.pl", "/check.pl"],
    );
    // Metadata can refer to dependencies, but each file must own only its own code.
    assertQlfSources(build, "/dp/compiled_grader.qlf", ["/dp/compiled_grader.pl", "/grader.pl"]);
    assertQlfSources(build, "/dp/include-0.qlf", ["/helpers.pl"]);
    assertQlfSources(build, "/dp/include-1.qlf", ["/check.pl"]);
    const [{ module: run, bridge: grader }, { module: student, bridge: studentBridge }] =
      await Promise.all([runtime.boot(initialize, options), runtime.boot(initialize, options)]);
    await Promise.all([installLibrary(run), installLibrary(student, "student_bridge")]);
    assert.equal(student.prolog.call("\\+ current_module(grader)."), true);
    assert.equal(run.prolog.call("\\+ current_module(dp_swipl_student)."), true);
    student.FS.writeFile(
      "/submission.pl",
      [":- use_module(library(clpfd)).", "actual(Domain) :- X in 3..5, fd_dom(X, Domain)."].join(
        "\n",
      ),
    );
    assert.equal(
      student.prolog.call("dp_swipl_student:load_submission('/submission.pl')."),
      true,
      stderr.join("\n"),
    );
    assert.equal(run.prolog.call("\\+ current_module(reference)."), true, stderr.join("\n"));
    for (const source of ["/grader.pl", "/helpers.pl", "/check.pl", "/reference.pl"]) {
      assert.equal(run.FS.analyzePath(source).exists, false);
    }
    loadCases(run, grader, cases);
    assert.equal(run.prolog.call("\\+ current_module(reference)."), true);
    assert.equal(run.prolog.call("source_file(helpers:read_domain(_), '/helpers.pl')."), true);
    assert.equal(
      run.prolog.call(
        "module_property(helpers, exports(Exports)), memberchk(equal_domain/2, Exports).",
      ),
      true,
    );
    assert.equal(
      run.prolog.call("\\+ current_predicate(dp_prolog_grader_script:build_expected/1)."),
      true,
    );
    assert.equal(
      run.prolog.call("\\+ current_predicate(dp_swipl_compiled_grader:build_only_rule/1)."),
      true,
    );
    const { host, requests } = testHost((payload) => ({
      outcome: "ok",
      payload: callSwiplStudent(studentBridge, payload, payloadBytes),
    }));
    assert.deepEqual(
      await gradeSwiplCase(grader, 0, host, payloadBytes),
      { ok: true },
      stderr.join("\n"),
    );
    assert.deepEqual(requests[0], { type: "beginTest", index: 0 });
    assert.deepEqual(requests.at(-1), verdict({ kind: "pass" }));
    assert.deepEqual(stdout, ["ok"]);
    assert.deepEqual(stderr, []);
  });

  void it("replays import selections, operators, DCG aliases and multifile clauses in a fresh VM", async () => {
    const [build, run] = await Promise.all([
      runtime.boot(initialize, bootOptions(64 * MiB)),
      runtime.boot(initialize, bootOptions(64 * MiB)),
    ]);
    await Promise.all([installLibrary(build.module), installLibrary(run.module)]);
    build.module.FS.writeFile(
      "/oracle.pl",
      ":- module(oracle, [expected//1]).\nexpected(N) --> [N].",
    );
    build.module.FS.writeFile(
      "/tokens.pl",
      [
        ":- module(tokens, [token//1, omitted/0, retained/0, op(500,xfx,checks)]).",
        "token(N) --> [N].",
        "omitted.",
        "retained.",
      ].join("\n"),
    );
    build.module.FS.writeFile("/first.pl", ":- multifile item/1.\nitem(first).");
    build.module.FS.writeFile("/second.pl", ":- multifile item/1.\nitem(second).");
    build.module.FS.writeFile(
      "/tests.pl",
      [
        ":- use_module('./oracle.pl', [expected//1 as oracle_token]).",
        ":- use_module('./tokens.pl', except([omitted/0, token//1])).",
        ":- use_module('./tokens.pl', [token//1 as read_token]).",
        "test(imports, [prepare(phrase(oracle_token(N),[7]))]) :-",
        "    require(phrase(read_token(N),[7])), require(retained), require(\\+ current_predicate(omitted/0)),",
        "    require(\\+ current_predicate(oracle_token/3)), require(current_op(500,xfx,dp_prolog_grader_script:checks)),",
        "    findall(X,item(X),Xs), require(Xs == [first,second]).",
      ].join("\n"),
    );
    const artifact = compileCases(
      build.module,
      build.bridge,
      "/tests.pl",
      ["/oracle.pl"],
      ["/tokens.pl", "/first.pl", "/second.pl"],
    );
    loadCases(run.module, run.bridge, artifact);
    const { host, requests } = testHost(() => assert.fail("unexpected student call"));
    assert.deepEqual(await gradeSwiplCase(run.bridge, 0, host, payloadBytes), { ok: true });
    assert.deepEqual(requests.at(-1), verdict({ kind: "pass" }));
  });

  void it("validates static grader calls directly from the compiled QLF", async () => {
    const fixtures = [
      {
        helper: "check :- reference:expected(42).",
        script: "test(check) :- check.",
        error: /\/helper\.pl:2:.*reference:expected\/1/,
      },
      {
        helper: "check.",
        script: "test(check) :- call(reference:expected(42)).",
        error: /grader\.pl:3:.*reference:expected\/1/,
      },
      {
        helper: "check.",
        script: "test(check, [true(missing_check)]) :- student_call(unknown_student_goal).",
        error: /grader\.pl:3:.*missing_check\/0/,
      },
      {
        helper: "check.",
        script:
          "test(check) :- student_call(unknown_student_goal, [on_exception(_, missing_handler)]).",
        error: /grader\.pl:3:.*missing_handler\/0/,
      },
      {
        helper: "check.",
        script:
          "test(check) :- student_call(H = 1, [handle(H)]), student_fetch(H, _, [on_vm_failure(missing_handler)]).",
        error: /grader\.pl:3:.*missing_handler\/0/,
      },
      {
        helper: "check.",
        script:
          "test(check) :- student_call(H = 1, [handle(H)]), student_fetch(H, 2, [on_mismatch(missing_handler)]).",
        error: /grader\.pl:3:.*missing_handler\/0/,
      },
      {
        helper: "check.",
        script: "test(check) :- require(check, missing_handler).",
        error: /grader\.pl:3:.*missing_handler\/0/,
      },
      {
        helper: "check.",
        script:
          'test(check) :- student_call(unknown_student_goal, [on_exception("Feedback")]), check.',
      },
    ];
    for (const fixture of fixtures) {
      const [build, verify] = await Promise.all([
        runtime.boot(initialize, bootOptions(64 * MiB)),
        runtime.boot(initialize, bootOptions(64 * MiB)),
      ]);
      await Promise.all([installLibrary(build.module), installLibrary(verify.module)]);
      build.module.FS.writeFile(
        "/reference.pl",
        ":- module(reference, [expected/1]). expected(42).",
      );
      build.module.FS.writeFile("/helper.pl", ":- module(helper, [check/0]).\n" + fixture.helper);
      build.module.FS.writeFile(
        "/grader.pl",
        ":- use_module(library(grader)).\n:- use_module('./helper.pl').\n" + fixture.script,
      );
      const artifact = compileCases(
        build.module,
        build.bridge,
        "/grader.pl",
        ["/reference.pl"],
        ["/helper.pl"],
      );
      const paths = installCases(verify.module, artifact);
      const result = JSON.parse(
        new TextDecoder().decode(verify.bridge.validateGrader(paths, payloadBytes)),
      ) as unknown;
      assert.ok(Array.isArray(result));
      if (fixture.error === undefined) {
        assert.equal(result[0], "ok", JSON.stringify(result));
      } else {
        assert.equal(result[0], "error", JSON.stringify({ fixture, result }));
        assert.match(String(result[1]), fixture.error);
      }
    }
  });
});
