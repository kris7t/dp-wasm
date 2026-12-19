import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";
import * as fc from "fast-check";

import {
  MAX_TEXT,
  type CallReply,
  type EndTestRequest,
  type GraderHost,
  type GraderRequest,
} from "@dp-wasm/core";
import {
  callSwiplStudent,
  gradeSwiplCase,
  runSwiplGrader,
  SwiplWasm,
  type SwiplBridgeModule,
} from "@dp-wasm/runtime-swipl";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";
import { cookRuntime } from "../src/qlf.ts";
import { handleGoal, term } from "./generators.ts";

const loader = new URL(import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));
const patchedWasm = new URL("../dist/swipl-web.wasm", import.meta.url);
const MiB = 1024 * 1024;
const page = 64 * 1024;
const payloadBytes = 64 * 1024;
const encoder = new TextEncoder();
interface TestInstance {
  module: initialize.SWIPLModule;
  bridge: SwiplBridgeModule;
}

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

  void it("reproduces each role's runtime QLF across clocks and source enumeration orders", async (t) => {
    const dir = new URL("../prolog/lib/", import.meta.url);
    const files = (await readdir(dir)).filter((file) => file.endsWith(".pl")).sort();
    const library = await Promise.all(
      files.map(async (fileName) => ({
        fileName,
        source: await readFile(new URL(fileName, dir), "utf8"),
      })),
    );
    let now = Date.UTC(2001, 0, 1);
    t.mock.method(Date, "now", () => now);
    for (const entry of ["student_bridge", "grader"] as const) {
      const expected = await readFile(new URL("../dist/" + entry + ".qlf", import.meta.url));
      for (const sources of [library, library.toReversed()]) {
        const bytes = await cookRuntime(runtime, initialize, entry, sources);
        assert.ok(expected.equals(bytes), entry + " differs from the built runtime");
        now += 5 * 365 * 86400000;
      }
    }
  });

  void it("cooks only the support files needed by each role and fails on source errors", async () => {
    const shared = ["bridge_io", "bridge_term", "bridge_handles"];
    const { module } = await runtime.boot(initialize, bootOptions(64 * MiB));
    module.FS.mkdir("/dp");
    for (const [entry, files] of [
      ["student_bridge", [...shared, "student_bridge"]],
      [
        "grader",
        [
          ...shared,
          "grader",
          "grader_bridge",
          "grader_verdict",
          "grader_compiler",
          "grader_qlf",
          "grader_cases",
          "grader_validator",
        ],
      ],
    ] as const) {
      const path = "/dp/" + entry + ".qlf";
      module.FS.writeFile(
        path,
        await readFile(new URL("../dist/" + entry + ".qlf", import.meta.url)),
      );
      assertQlfSources(
        module,
        path,
        files.map((name) => "/dp/" + name + ".pl"),
      );
    }
    await assert.rejects(
      cookRuntime(runtime, initialize, "student_bridge", [
        { fileName: "student_bridge.pl", source: ":- module(broken, []).\nbroken(." },
      ]),
      /Could not compile student_bridge.qlf: .*Syntax error/is,
    );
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
      ["require_handler", "passed"],
      ["ignored_attributed", "passed"],
    ] as const) {
      assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:" + name + ")."), true);
      assert.deepEqual(
        await runSwiplGrader(grader.bridge, callStudent, payloadBytes),
        [status],
        name,
      );
      assert.equal(student.module.prolog.call("\\+ dp_swipl_student:cursor(_, _)."), true, name);
    }
  });

  void it("restores known names, retains unknown names as text and round-trips reserved terms", async () => {
    const { grader, callStudent } = await bridgeInstances(runtime);
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:terms)."), true);
    assert.deepEqual(await runSwiplGrader(grader.bridge, callStudent, payloadBytes), ["passed"]);
  });

  void it("transfers dicts with shared variables and matches kept dicts without unification", async () => {
    const { grader, callStudent } = await bridgeInstances(runtime);
    for (const name of ["dicts", "unknown_dicts", "handle_dict", "handle_list"]) {
      assert.equal(grader.module.prolog.call(`dp_swipl_grader:start(cases:${name}).`), true);
      assert.deepEqual(
        await runSwiplGrader(grader.bridge, callStudent, payloadBytes),
        ["passed"],
        name,
      );
    }
  });

  void it("counts a million terms including the list root and tail", async () => {
    const student = await runtime.boot(initialize, bootOptions(256 * MiB));
    await installLibrary(student.module, "student_bridge");
    // Test the structural boundary inside Wasm, independently of JSON size.
    // The list itself and its tail count in addition to the elements.
    assert.equal(
      student.module.prolog.call(
        "length(L,999998), maplist(=([]),L), dp_swipl_term:encode_term(student,L,Tokens), length(Tokens,1000000).",
      ),
      true,
    );
  });

  void it("transfers terms within the shared limits and rejects oversized terms", async () => {
    const limit = MiB;
    const { grader, student, callStudent } = await bridgeInstances(runtime, limit, 256 * MiB);
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:large_terms)."), true);
    assert.deepEqual(await runSwiplGrader(grader.bridge, callStudent, limit), ["passed"]);
    await installCompiledCases(runtime, grader, [
      "test(depth_limit) :- student_call(deep(10000,_Deep)).",
      // Include both the outer bindings list and the returned list.
      "test(count_limit) :- student_call(large_list(999997,_List)).",
    ]);
    for (const index of [0, 1]) {
      const { host, requests } = testHost((payload) => ({
        outcome: "ok",
        payload: callSwiplStudent(student.bridge, payload, limit),
      }));
      assert.deepEqual(await gradeSwiplCase(grader.bridge, index, host, limit), { ok: true });
      assert.deepEqual(requests.at(-2), {
        type: "rejectReply",
        testId: "test",
        detail: "the reply exceeds the transfer limits (1000000 terms, nested 10000 deep)",
      });
      assert.deepEqual(
        requests.at(-1),
        failureVerdict({ kind: "fail" }, "The student VM returned an invalid reply."),
      );
      student.bridge.finishStudentSession();
    }
  });

  void it("rejects malformed, oversized and misrouted replies before decoding them in Prolog", async () => {
    const { grader } = await bridgeInstances(runtime);
    const limit = MiB;
    const tooDeep = JSON.stringify([
      "answer",
      0,
      "last",
      [
        ["list", 1],
        ...Array.from({ length: 10_000 }, () => ["compound", "node", 1]),
        ["nil"],
        ["nil"],
      ],
      null,
      null,
    ]);
    for (const [reply, expected] of [
      [
        '["answer",0,"last",[["atom",{"dp_untrusted_json_key":"x"}]],null,null]',
        /invalid SWI-Prolog student reply/,
      ],
      ['["answer",1,"last",[["nil"]],null,null]', /reply does not match/],
      ['["answer",0,"last",[["nil"]],null,null]', /wrong number of bindings/],
      ['["answer",0,"last",[["compound","x",1]],null,null]', /invalid SWI-Prolog student reply/],
      [
        '["answer",0,"last",[["list",1],["number","invalid"],["nil"]],null,null]',
        /Invalid term in SWI-Prolog student reply/,
      ],
      [
        '["answer",0,"last",[["list",1],["dict",2],["atom","tag"],["atom","dp_untrusted_dict_key"],["number","1"],["atom","dp_untrusted_dict_key"],["number","2"],["nil"]],null,null]',
        /Invalid term in SWI-Prolog student reply/,
      ],
      [
        '["answer",0,"last",[["list",1],["dict",1],["atom","tag"],["var",0],["number","1"],["nil"]],null,null]',
        /Invalid term in SWI-Prolog student reply/,
      ],
      [
        '["answer",0,"last",[["list",1],["dict",1],["atom","tag"],["atom","key"],["nil"]],null,null]',
        /invalid SWI-Prolog student reply/,
      ],
      [
        '["answer",0,"last",[["list",1000000],["nil"]],null,null]',
        /invalid SWI-Prolog student reply/,
      ],
      [tooDeep, /invalid SWI-Prolog student reply/],
      [
        '["answer",0,"last",[["list",1],["ref",0,0],["nil"]],null,null]',
        /invalid SWI-Prolog student reply/,
      ],
      [
        '["answer",0,"last",[["list",1],["number","42"],["nil"]],12,null]',
        /returned invalid snapshots/,
      ],
      [" ".repeat(limit + 1), /student reply exceeds its limit/],
    ] as const) {
      assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:det)."), true);
      let requests = 0;
      const callStudent = () =>
        Promise.resolve(encoder.encode(requests++ === 0 ? '["opened",0]' : reply));
      await assert.rejects(runSwiplGrader(grader.bridge, callStudent, limit), expected);
      assert.equal(grader.module.prolog.call("\\+ dp_swipl_grader:running_engine(_)."), true);
    }
    assert.equal(
      grader.module.prolog.call(
        '\\+ (current_atom(A), atom_string(A, Text), memberchk(Text, ["dp_untrusted_json_key", "dp_untrusted_dict_key"])).',
      ),
      true,
    );
  });

  void it("checks cursor and snapshot identities throughout nested queries", async () => {
    const { grader, student, callStudent } = await bridgeInstances(runtime);
    const histories = fc.array(fc.boolean(), { minLength: 2, maxLength: 6 });
    await fc.assert(
      fc.asyncProperty(histories, fc.nat(10), async (fetches, offset) => {
        const calls = fetches.map((fetch, i) => {
          const h = "H" + String(i);
          const d = "D" + String(i);
          const source = i === 0 ? "0" : "H" + String(i - 1);
          const call = `student_call((choices(${h}), ${d}=${source}),[handle(${h}),detached(${d})])`;
          return call + (fetch ? `,student_fetch(${h},1)` : "");
        });
        const target = 1 + (offset % (calls.length - 1));
        // Exercise the same history both intact and with one altered reply.
        for (const [fault, expected] of [
          ["none", undefined],
          ["cursor", /reused an open cursor/],
          ["snapshot", /invalid snapshots/],
          ["collision", /invalid snapshots/],
          ["count", /wrong number of bindings/],
          ["kind", /does not match/],
          ["close", /does not match/],
        ] as const) {
          assert.equal(
            grader.module.prolog.call("dp_swipl_grader:start(cases:once((" + calls.join() + ")))."),
            true,
          );
          let opened = 0;
          let cursor: unknown;
          let snapshot: unknown;
          let changed = false;
          const pending = runSwiplGrader(
            grader.bridge,
            async (request) => {
              assert.ok(!changed, "no requests after a rejected reply");
              const bytes = await callStudent(request);
              const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
              assert.ok(Array.isArray(parsed));
              const reply: unknown[] = parsed;
              if (reply[0] === "opened") {
                if (opened === 0) cursor = reply[1];
                if (opened++ === target && fault === "cursor") {
                  changed = true;
                  return encode(["opened", cursor]);
                }
              }
              if (reply[0] === "answer") {
                if (opened === 1) snapshot = reply[4];
                if (opened === target + 1) {
                  if (fault === "snapshot") reply[4] = snapshot;
                  else if (fault === "collision") reply[5] = reply[4];
                  else if (fault === "count") reply[3] = [["list", 1], ["nil"], ["nil"]];
                  else if (fault === "kind") reply.splice(0, reply.length, "closed", reply[1]);
                  else return bytes;
                  changed = true;
                  return encode(reply);
                }
              }
              if (reply[0] === "closed" && fault === "close") {
                changed = true;
                return encode(["closed", cursor]);
              }
              return bytes;
            },
            payloadBytes,
          );
          try {
            if (expected === undefined) assert.deepEqual(await pending, ["passed"]);
            else {
              await assert.rejects(pending, expected);
              assert.ok(changed);
            }
            assert.equal(grader.module.prolog.call("\\+ dp_swipl_grader:running_engine(_)."), true);
          } finally {
            student.bridge.finishStudentSession();
          }
        }
      }),
      { numRuns: 12 },
    );
  });

  void it("keeps live aliases, detached copies and CLP(FD) snapshots across branching calls", async () => {
    const { grader, student, callStudent } = await bridgeInstances(runtime);
    for (const name of [
      "handle_branches",
      "handle_merge",
      "handle_chain",
      "handle_detach",
      "handle_clpfd",
      "handle_cycle",
      "handle_fetch",
      "escaped_handle",
    ]) {
      assert.equal(grader.module.prolog.call(`dp_swipl_grader:start(cases:${name}).`), true);
      assert.deepEqual(
        await runSwiplGrader(grader.bridge, callStudent, payloadBytes),
        ["passed"],
        name,
      );
      assert.equal(student.module.prolog.call("\\+ dp_swipl_student:cursor(_, _)."), true, name);
      student.bridge.finishStudentSession();
      assert.equal(
        student.module.prolog.call(
          "\\+ dp_swipl_handles:snapshot(_, _), \\+ recorded(dp_swipl_snapshot, _, _).",
        ),
        true,
        name,
      );
    }
  });

  void it("round-trips generated terms and reads shared subterms without refinement", async () => {
    const run = await goalRunner(runtime);
    await fc.assert(
      fc.asyncProperty(term, fc.boolean(), async (source, shared) => {
        const text = JSON.stringify("pair(" + source + ",X)");
        await run(
          [
            "Text = " + text,
            "student_call((term_string(pair(A,B),Text), H=pair(A,B)),[handle(H)])",
            "student_call((term_string(Original,Text), Original =@= pair(A,B)))",
            "student_fetch(H,pair(A,B))",
            "student_fetch(H,pair(C,D))",
            "pair(C,D) =@= pair(A,B)",
            "student_call((term_string(Again,Text), H =@= Again))",
            "student_call(with_attr(Shared,Distinct),[handle(Shared),handle(Distinct)])",
            "student_call(W=box(H," + (shared ? "Shared" : "Distinct") + "),[handle(W)])",
            (shared ? "" : "\\+ ") + "student_fetch(W,box(_,pair(X,X)),[handle(X)])",
            "\\+ student_fetch(W,box(_,pair(1,_)))",
            "student_call(\\+ hook_ran)",
            '\\+ (current_atom(Atom), atom_string(Atom, Name), memberchk(Name, ["dp_fresh_name","dp_fresh_functor","dp_fresh_tag","dp_fresh_key"]))',
          ].join(", "),
        );
      }),
      { numRuns: 40 },
    );
  });

  void it("keeps live and detached handles consistent with a variable-sharing model", async () => {
    const run = await goalRunner(runtime);
    await fc.assert(
      fc.asyncProperty(handleGoal, (goal) => run(goal)),
      { numRuns: 50 },
    );
  });

  void it("enumerates the same answers and choice points as local member/2", async () => {
    const run = await goalRunner(runtime);
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat(4), { maxLength: 10 }), async (values) => {
        const list = "[" + values.join() + "]";
        await run("findall(X, student_call(member(X," + list + ")), Answers), Answers == " + list);
        await run(
          "student_call(member(X," + list + "))",
          values.length === 0 ? "failed" : values.length === 1 ? "passed" : "nondeterministic",
        );
      }),
      { numRuns: 35 },
    );
  });

  void it("lets a student use file I/O while exchanging UTF-8 messages", async () => {
    const { grader, student, callStudent } = await bridgeInstances(runtime);
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:file_io)."), true);
    assert.deepEqual(await runSwiplGrader(grader.bridge, callStudent, payloadBytes), ["passed"]);
    assert.equal(student.module.FS.readFile("/notes.txt", { encoding: "utf8" }), "árvíz 🌻");
    assert.equal(grader.module.FS.analyzePath("/notes.txt").exists, false);
  });

  void it("bounds a Wasm reply before copying it out and leaves the foreign query closed", async () => {
    const { grader, student, callStudent } = await bridgeInstances(runtime);
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:big_reply)."), true);
    await assert.rejects(
      runSwiplGrader(grader.bridge, callStudent, payloadBytes),
      /bridge message exceeds its limit/,
    );
    assert.equal(student.module.prolog.call("\\+ dp_swipl_student:cursor(_, _)."), true);
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:det)."), true);
    assert.deepEqual(await runSwiplGrader(grader.bridge, callStudent, payloadBytes), ["passed"]);
  });

  void it("accepts exactly the encoded reply bytes including multibyte text", async () => {
    const { student } = await bridgeInstances(runtime);
    const request = encode([
      "open",
      [
        ["compound", "=", 2],
        ["var", 0],
        ["string", "🌻".repeat(64)],
      ],
      [[0, "value"]],
      [],
    ]);
    function reply(id: number, limit: number) {
      const opened = callSwiplStudent(student.bridge, request, payloadBytes);
      assert.deepEqual(JSON.parse(new TextDecoder().decode(opened)), ["opened", id]);
      return callSwiplStudent(student.bridge, encode(["next", id]), limit);
    }
    // Keep the cursor IDs one digit long so the three replies have equal size.
    const size = reply(0, payloadBytes).byteLength;
    assert.equal(reply(1, size).byteLength, size);
    assert.throws(() => reply(2, size - 1), /bridge message exceeds its limit/);
  });

  void it("evaluates compiled expectations and reports feedback through GraderHost", async () => {
    const { grader, student } = await bridgeInstances(runtime);
    const attributed =
      "the reply contains an attributed variable that cannot be transferred by value";
    const cyclic = "the reply contains a cyclic term that cannot be transferred by value";
    const tests: [string, EndTestRequest | RegExp, string?][] = [
      ["test(short_form) :- student_call(one(X)), X == 42.", verdict({ kind: "pass" })],
      [
        "test(short_form_fails) :- fail.",
        failureVerdict({ kind: "fail" }, "The test body failed."),
      ],
      [
        "test(short_form_choices) :- student_call(tricky(ok)).",
        failureVerdict({ kind: "fail" }, "The test body left a choice point."),
      ],
      [
        "test(det, [true(X == ok)]) :- student_call(tricky(X)).",
        failureVerdict({ kind: "fail" }, "The test body left a choice point."),
      ],
      ["test(check_det, [true(student_call(one(42)))]) :- true.", verdict({ kind: "pass" })],
      [
        "test(check_choices, [true(student_call(tricky(ok)))]) :- true.",
        failureVerdict({ kind: "fail" }, "The check left a choice point."),
      ],
      [
        "test(check_local_choices, [true(member(1,[1,1]))]) :- true.",
        failureVerdict({ kind: "fail" }, "The check left a choice point."),
      ],
      [
        "test(check_once, [true(once(student_call(tricky(ok))))]) :- true.",
        verdict({ kind: "pass" }),
      ],
      [
        "test(check_cleanup, [true(student_call(raises_at_close(_)))]) :- true.",
        failureVerdict({ kind: "fail" }, "The student call threw cleanup_problem."),
      ],
      [
        "test(check_student_error, [true(student_call(raises))]) :- true.",
        failureVerdict({ kind: "fail" }, "The student call threw dp_test_exception(3)."),
      ],
      [
        "test(check_grader_error, [true(throw(dp_test_exception(3)))]) :- true.",
        /expectations\.pl:\d+: dp_test_exception\(3\)/,
      ],
      [
        "test(local_helpers, [true(expected_answer(Actual))]) :- read_answer(Actual).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(local_exception_handler) :- student_call(raises, [on_exception(Error, recover(N, Error))]), N == 3.",
        verdict({ kind: "pass" }),
      ],
      ["test(local_meta) :- twice(read_answer(42)).", verdict({ kind: "pass" })],
      [
        "test(local_dynamic) :- assertz(seen(mark)), retract(seen(mark)), \\+ seen(_).",
        verdict({ kind: "pass" }),
      ],
      ["test(local_table) :- once(path(a,c)).", verdict({ kind: "pass" })],
      ["test(local_wildcard) :- ignore_attributed.", verdict({ kind: "pass" })],
      ...[
        "require(fail, student_call(attributed(_)))",
        "student_call(raises, [on_exception(student_call(attributed(_)))])",
        "student_call(raises, [on_exception(dp_test_exception(N), (N == 3, student_call(attributed(_))))])",
        "student_call(model(H), [handle(H)]), student_fetch(H, other, [on_mismatch(student_fetch(H, pair(_,_)))])",
        "student_call(raises, [on_exception(require(fail, student_call(attributed(_))))])",
      ].map<[string, EndTestRequest]>((goal) => [
        "test(inline) :- " + goal + ".",
        verdict({ kind: "pass" }),
      ]),
      [
        "test(named) :- require(fail, student_call(attributed(_Named))).",
        failureVerdict({ kind: "fail" }, "The student VM returned an invalid reply."),
        attributed,
      ],
      [
        "test(nested_cut) :- once((student_call(watch(outer)), student_call(watch(inner)))), student_call(logged([inner,outer])).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(nested_exit) :- student_call(throw_on_close(outer)), student_call(throw_on_close(inner)), pass.",
        failureVerdict({ kind: "fail" }, "The student call threw inner."),
      ],
      [
        "test(save_handle) :- student_call(H = 7, [handle(H)]), recorda(saved, H).",
        verdict({ kind: "pass" }),
      ],
      ...["student_fetch(H, _)", "student_call(H = 7)", "detach(H, _)"].map<[string, RegExp]>(
        (goal) => [
          "test(stale) :- once(recorded(saved,H)), term_attvars(H,[_]), " + goal + ".",
          /domain_error\(student_handle,/,
        ],
      ),
      ...(
        [
          [
            "student_call(true, [on_exception(pass), on_exception(fail)])",
            "student_operation_options",
          ],
          ["student_call(X = 1, [ignore(X), handle(X)])", "student_transfer_modes"],
          ["student_call(true, [handle(_Absent)])", "student_transfer_option"],
          ["student_call(true, [on_mismatch(pass)])", "student_transfer_option"],
          [
            "student_call(H = 1, [handle(H)]), student_fetch(H, 1, [on_exception(pass)])",
            "student_transfer_option",
          ],
        ] as const
      ).map<[string, RegExp]>(([goal, error]) => [
        "test(invalid) :- " + goal + ".",
        new RegExp("domain_error\\(" + error + ","),
      ]),
      [
        "test(build_only) :- \\+ current_predicate(build_tests/0), \\+ nb_current(dp_build_marker, _).",
        verdict({ kind: "pass" }),
      ],
      ["test(single, [all(X == [ok])]) :- student_call(tricky(X)).", verdict({ kind: "pass" })],
      [
        "test(bag, [all(X == [2, 1, 2])]) :- student_call(member(X, [2, 1, 2])).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(set, [set(X == [1, 2])]) :- student_call(member(X, [2, 1, 2])).",
        verdict({ kind: "pass" }),
      ],
      [
        'test(order, [all(X == [2, 1]), feedback("Order matters.")]) :- student_call(choices(X)).',
        failureVerdict({ kind: "fail" }, "Order matters."),
      ],
      ["test(fail, [fail]) :- student_call(fail).", verdict({ kind: "pass" })],
      [
        "test(expected_exception, []) :- student_call(raises, [on_exception(dp_test_exception(3), pass)]), fail_test.",
        verdict({ kind: "pass" }),
      ],
      [
        "test(catch_cleanup, []) :- catch((once(student_call(raises_at_close(_))), student_call(true)), cleanup_problem, true).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(cleanup_failure, []) :- once(student_call(raises_at_close(_))).",
        failureVerdict({ kind: "fail" }, "The student call threw cleanup_problem."),
      ],
      [
        "test(unexpected, []) :- student_call(raises).",
        failureVerdict({ kind: "fail" }, "The student call threw dp_test_exception(3)."),
      ],
      [
        "test(exception_fail, [fail]) :- student_call(raises, [on_exception(fail_test)]).",
        failureVerdict({ kind: "fail" }, "The student call threw dp_test_exception(3)."),
      ],
      [
        "test(exception_logical_failure, [fail]) :- student_call(raises, [on_exception(fail)]).",
        verdict({ kind: "pass" }),
      ],
      ...[
        'on_exception("Invalid input.")',
        'on_exception(fail_test("Invalid input."))',
        'on_exception(_, "Invalid input.")',
        'on_exception(_, fail_test("Invalid input."))',
      ].map<[string, EndTestRequest]>((option, index) => [
        `test(exception_feedback(${String(index)}), [feedback("Fallback")]) :- student_call(raises, [${option}]), throw(unreachable).`,
        verdict({ kind: "fail" }, "Invalid input."),
      ]),
      [
        'test(exception_silent, [feedback("Fallback")]) :- student_call(raises, [on_exception(fail_test(none))]).',
        verdict({ kind: "fail" }),
      ],
      [
        'test(transfer, [feedback("Could not transfer the answer.")]) :- student_call(attributed(_Named)).',
        failureVerdict({ kind: "fail" }, "Could not transfer the answer."),
        attributed,
      ],
      [
        'test(call_transfer_feedback, []) :- student_call(attributed(_Named), [on_exception("Wrong handler"), on_vm_failure("Could not read the answer.")]).',
        verdict({ kind: "fail" }, "Could not read the answer."),
        attributed,
      ],
      [
        'test(fetch_feedback, []) :- student_call(attributed(H), [handle(H)]), student_fetch(H, _Value, [on_vm_failure("Could not fetch the value.")]), throw(unreachable).',
        verdict({ kind: "fail" }, "Could not fetch the value."),
        attributed,
      ],
      [
        'test(fetch_pattern_handler, []) :- student_call(model(H), [handle(H)]), student_fetch(H, pair(_Value,_), [on_vm_failure(protocol_error, fail_test("The field needs a handle."))]).',
        verdict({ kind: "fail" }, "The field needs a handle."),
        attributed,
      ],
      [
        "test(cyclic_transfer) :- student_call(X = node(X)).",
        failureVerdict({ kind: "fail" }, "The student VM returned an invalid reply."),
        cyclic,
      ],
      [
        "test(blob_transfer) :- student_call(current_output(Stream)).",
        failureVerdict({ kind: "fail" }, "The student VM returned an invalid reply."),
        "the reply contains an opaque Prolog blob that cannot be transferred by value",
      ],
      [
        "test(exception_transfer) :- student_call((X = node(X), throw(X))).",
        failureVerdict({ kind: "fail" }, "The student VM returned an invalid reply."),
        cyclic,
      ],
      [
        "test(cleanup_transfer) :- student_call(setup_call_cleanup(true, member(_, [1,2]), (X = node(X), throw(X)))), pass.",
        failureVerdict({ kind: "pass" }, "The student VM returned an invalid reply."),
        cyclic,
      ],
      [
        "test(fetch_mismatch, [fail]) :- student_call(H = pair(a,b), [handle(H)]), student_fetch(H, pair(a,c)).",
        verdict({ kind: "pass" }),
      ],
      [
        'test(fetch_mismatch_feedback) :- student_call(H = pair(a,b), [handle(H)]), student_fetch(H, pair(a,c), [on_mismatch("Expected a matching pair.")]).',
        verdict({ kind: "fail" }, "Expected a matching pair."),
      ],
      [
        "test(fetch_mismatch_partial, [max_score(2)]) :- student_call(H = pair(a,b), [handle(H)]), student_fetch(H, pair(a,c), [on_mismatch(score(1))]).",
        failureVerdict({ kind: "score", score: 1 }, "The kept term did not match pair(a,c)."),
      ],
      [
        "test(fetch_mismatch_recovery, [true(X == default)]) :- student_call(H = pair(a,b), [handle(H)]), student_fetch(H, other(X), [on_mismatch(X = default)]), student_fetch(H, pair(a,b), [on_mismatch(throw(unreachable))]).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(wildcard) :- findall(ok, student_call(attributed(_)), [ok]).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(grader_error, []) :- catch(student_call(raises), dp_test_exception(3), true), throw(dp_test_exception(3)).",
        /expectations\.pl:\d+: dp_test_exception\(3\)/,
      ],
      [
        "test(grader_error_in_failure, [fail]) :- throw(dp_test_exception(3)).",
        /expectations\.pl:\d+: dp_test_exception\(3\)/,
      ],
      [
        'test(exception_score, [max_score(4)]) :- student_call(raises, [on_exception(dp_test_exception(N), score(N, "Partial credit"))]), throw(unreachable).',
        verdict({ kind: "score", score: 3 }, "Partial credit"),
      ],
      [
        'test(exception_score_unconditional, [max_score(4)]) :- student_call(raises, [on_exception(score(1, "Partial credit"))]), throw(unreachable).',
        verdict({ kind: "score", score: 1 }, "Partial credit"),
      ],
      [
        "test(exception_score_diagnostic, [max_score(2)]) :- student_call(raises, [on_exception(score(1))]).",
        failureVerdict({ kind: "score", score: 1 }, "The student call threw dp_test_exception(3)."),
      ],
      [
        "test(exception_helper_diagnostic, [max_score(2)]) :- student_call(raises, [on_exception(award_partial_credit)]).",
        failureVerdict({ kind: "score", score: 1 }, "The student call threw dp_test_exception(3)."),
      ],
      [
        'test(exception_helper_fallback, [max_score(2), feedback("Fallback")]) :- student_call(raises, [on_exception(award_partial_credit)]).',
        failureVerdict({ kind: "score", score: 1 }, "Fallback"),
      ],
      [
        "test(exception_action_scope, [max_score(2)]) :- student_call(raises, [on_exception(true)]), score(1).",
        verdict({ kind: "score", score: 1 }),
      ],
      [
        "test(handler_goal, [true(Result == recovered)]) :- student_call(raises, [on_exception(Result = recovered)]).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(handler_error, []) :- student_call(raises, [on_exception(dp_test_exception(N), throw(dp_test_exception(N)))]).",
        /expectations\.pl:\d+: dp_test_exception\(3\)/,
      ],
      [
        "test(handler_forwards, []) :- student_call(raises, [on_exception(Error, rethrow_student(Error))]).",
        failureVerdict({ kind: "fail" }, "The student call threw dp_test_exception(3)."),
      ],
      [
        "test(pattern_miss, []) :- student_call(raises, [on_exception(dp_test_exception(4), pass)]).",
        failureVerdict({ kind: "fail" }, "The student call threw dp_test_exception(3)."),
      ],
      [
        "test(require_binds, [true(X == key)]) :- require(pair(X, 2) = pair(key, 2)).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(require_choices, []) :- require(student_call(tricky(X))), X == ok.",
        failureVerdict({ kind: "fail" }, "The test body left a choice point."),
      ],
      [
        'test(require_score, [max_score(2)]) :- require(pair(a, 2) = pair(b, 2), score(1, "Second field matches")), throw(unreachable).',
        verdict({ kind: "score", score: 1 }, "Second field matches"),
      ],
      [
        "test(require_helper_diagnostic, [max_score(2)]) :- require(a = b, award_partial_credit).",
        failureVerdict({ kind: "score", score: 1 }, "The check a=b failed."),
      ],
      [
        "test(require_helper_suppressed, [max_score(2), feedback(none)]) :- require(a = b, award_partial_credit).",
        verdict({ kind: "score", score: 1 }),
      ],
      [
        'test(require_helper_override, [max_score(2), feedback("Fallback")]) :- require(a = b, (true, score(1, "Explicit"))).',
        verdict({ kind: "score", score: 1 }, "Explicit"),
      ],
      [
        "test(require_nested_diagnostic, [max_score(2)]) :- require(a = b, require(c = d, award_partial_credit)).",
        failureVerdict({ kind: "score", score: 1 }, "The check c=d failed."),
      ],
      [
        "test(require_nested_scope, [max_score(2)]) :- require(a = b, (require(c = d, true), award_partial_credit)).",
        failureVerdict({ kind: "score", score: 1 }, "The check a=b failed."),
      ],
      [
        "test(require_scope_return, [max_score(2)]) :- once(require(a = b, member(_, [1,2]))), score(1).",
        verdict({ kind: "score", score: 1 }),
      ],
      [
        "test(require_scope_redo, [max_score(2)]) :- require(a = b, (member(N, [1,2]), (N == 2 -> award_partial_credit ; true))), N == 2.",
        failureVerdict({ kind: "score", score: 1 }, "The check a=b failed."),
      ],
      [
        "test(require_scope_failure, [max_score(2)]) :- (require(a = b, false) ; score(1)).",
        verdict({ kind: "score", score: 1 }),
      ],
      [
        "test(require_scope_exception, [max_score(2)]) :- catch(require(a = b, throw(recovery_error)), recovery_error, true), score(1).",
        verdict({ kind: "score", score: 1 }),
      ],
      [
        "test(require_scope_caught_verdict, [max_score(2)]) :- catch(require(a = b, award_partial_credit), _, true), score(1).",
        verdict({ kind: "score", score: 1 }),
      ],
      [
        "test(exception_nested_diagnostic, [max_score(2)]) :- student_call(raises, [on_exception(require(a = b, award_partial_credit))]).",
        failureVerdict({ kind: "score", score: 1 }, "The check a=b failed."),
      ],
      [
        "test(qualified_failure_action, [fail]) :- require(fail, system:fail).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(require_fail, [fail]) :- require(fail), throw(unreachable).",
        failureVerdict({ kind: "fail" }, "The check fail failed."),
      ],
      [
        'test(require_message, []) :- require(a = b, "Expected matching keys."), throw(unreachable).',
        verdict({ kind: "fail" }, "Expected matching keys."),
      ],
      [
        "test(require_action, [true(Result == recovered)]) :- require(fail, Result = recovered).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(require_skips_action, []) :- require(true, throw(unreachable)).",
        verdict({ kind: "pass" }),
      ],
      [
        "test(require_action_error, []) :- require(fail, throw(recovery_error)).",
        /expectations\.pl:\d+: recovery_error/,
      ],
      [
        "test(require_raises, []) :- require(student_call(raises), pass).",
        failureVerdict({ kind: "fail" }, "The student call threw dp_test_exception(3)."),
      ],
      [
        "test(early_cleanup, []) :- student_call(raises_at_close(_)), pass.",
        failureVerdict({ kind: "fail" }, "The student call threw cleanup_problem."),
      ],
      [
        'test(partial, [max_score(2), feedback("Found one answer.")]) :- score(1).',
        failureVerdict({ kind: "score", score: 1 }, "Found one answer."),
      ],
      [
        'test(prepared_feedback, [max_score(2), prepare(format(string(Text), "Case ~d", [2])), feedback(Text)]) :- require(a = b, score(1)).',
        failureVerdict({ kind: "score", score: 1 }, "Case 2"),
      ],
      [
        'test(computed_verdict, [max_score(2), feedback("Fallback")]) :- student_call(one(X)), format(string(Text), "Received ~d", [X]), finish_test(score(1, Text)).',
        verdict({ kind: "score", score: 1 }, "Received 42"),
      ],
      [
        'test(full_feedback, [max_score(2), feedback("Fallback")]) :- score(1.9999999, "Full credit").',
        verdict({ kind: "score", score: 1.9999999 }, "Full credit"),
      ],
      [
        'test(full, [max_score(2), feedback("Fallback")]) :- score(1.9999999).',
        failureVerdict({ kind: "score", score: 1.9999999 }, "Fallback"),
      ],
      [
        'test(silent, [max_score(2), feedback("Fallback")]) :- score(1, none).',
        verdict({ kind: "score", score: 1 }),
      ],
      ["test(silent_diag, [feedback(none), true(fail)]) :- true.", verdict({ kind: "fail" })],
      [
        'test(zero_pass, [max_score(0), feedback("Fallback")]) :- pass.',
        failureVerdict({ kind: "pass" }, "Fallback"),
      ],
      [
        "test(bad_verdict) :- finish_test(nonsense).",
        /expectations\.pl:\d+: error\(domain_error\(grader_verdict,nonsense\),/,
      ],
    ];
    await installCompiledCases(runtime, grader, [
      ":- initialization(nb_setval(dp_build_marker, true), now).",
      ":- meta_predicate twice(0).",
      ":- dynamic seen/1.",
      ":- table path/2.",
      "build_tests :- nb_current(dp_build_marker, true).",
      "read_answer(X) :- student_call(one(X)).",
      "expected_answer(42).",
      "recover(N, dp_test_exception(N)).",
      "award_partial_credit :- score(1).",
      "twice(Goal) :- call(Goal), call(Goal).",
      "path(X,Y) :- edge(X,Y).",
      "path(X,Y) :- path(X,Z), edge(Z,Y).",
      "edge(a,b).",
      "edge(b,c).",
      "ignore_attributed :- student_call(attributed(_)).",
      ...tests.map(([source]) => source),
    ]);
    for (const [index, [source, expected, rejection]] of tests.entries()) {
      const { host, requests } = testHost((payload) => ({
        outcome: "ok",
        payload: callSwiplStudent(student.bridge, payload, payloadBytes),
      }));
      assert.deepEqual(
        await gradeSwiplCase(grader.bridge, index, host, payloadBytes),
        { ok: true },
        source,
      );
      assert.deepEqual(requests[0], { type: "beginTest", index });
      const ended = requests.at(-1);
      if (source.startsWith("test(stale)")) assert.equal(requests.length, 2, source);
      if (expected instanceof RegExp) {
        assert.ok(ended?.type === "endTest" && ended.outcome.kind === "grader_error", source);
        assert.match(ended.outcome.error, expected);
      } else {
        assert.deepEqual(ended, expected, source);
      }
      if (rejection !== undefined) {
        assert.deepEqual(
          requests.at(-2),
          {
            type: "rejectReply",
            testId: "test",
            detail: rejection,
          },
          source,
        );
        // The real coordinator discards the student VM on a rejected reply.
        student.bridge.finishStudentSession();
      }
      assert.equal(student.module.prolog.call("\\+ dp_swipl_student:cursor(_, _)."), true, source);
    }
  });

  void it("handles terminal VM failures separately from student exceptions", async () => {
    const { grader, student } = await bridgeInstances(runtime);
    const studentReply = (payload: Uint8Array): CallReply => ({
      outcome: "ok",
      payload: callSwiplStudent(student.bridge, payload, payloadBytes),
    });
    const failAt = (operation: string, reply: CallReply, occurrence = 1) => {
      let seen = 0;
      return (payload: Uint8Array) => {
        const request: unknown = JSON.parse(new TextDecoder().decode(payload));
        assert.ok(Array.isArray(request));
        if (request[0] === operation && ++seen === occurrence) return reply;
        return studentReply(payload);
      };
    };
    const cases: [string, (payload: Uint8Array) => CallReply, EndTestRequest | RegExp][] = [
      [
        'test(default) :- student_call(raises, [on_exception("Wrong handler")]).',
        () => ({ outcome: "timeout" }),
        failureVerdict({ kind: "fail" }, "The student VM ran out of time."),
      ],
      [
        'test(shorthand) :- student_call(work, [on_vm_failure("Could not run work.")]), throw(unreachable).',
        () => ({ outcome: "crashed" }),
        verdict({ kind: "fail" }, "Could not run work."),
      ],
      [
        'test(pattern_miss, [feedback("Fallback")]) :- student_call(work, [on_vm_failure(timeout, pass)]).',
        () => ({ outcome: "output_limit" }),
        failureVerdict({ kind: "fail" }, "Fallback"),
      ],
      [
        'test(silent, [feedback("Fallback")]) :- student_call(work, [on_vm_failure(fail_test(none))]).',
        () => ({ outcome: "timeout" }),
        verdict({ kind: "fail" }),
      ],
      [
        'test(pass, [feedback("Fallback")]) :- student_call(work, [on_vm_failure(pass)]).',
        () => ({ outcome: "timeout" }),
        failureVerdict({ kind: "pass" }, "Fallback"),
      ],
      [
        'test(score, [max_score(2)]) :- student_call(work, [on_vm_failure(crashed, score(2, "Credit requested"))]).',
        () => ({ outcome: "crashed" }),
        verdict({ kind: "score", score: 2 }, "Credit requested"),
      ],
      [
        'test(next, [all(X == [1,2])]) :- student_call(choices(X), [on_vm_failure(timeout, "No second answer.")]).',
        failAt("next", { outcome: "timeout" }, 2),
        verdict({ kind: "fail" }, "No second answer."),
      ],
      [
        'test(fetch) :- student_call(H = 7, [handle(H)]), student_fetch(H, Value, [on_vm_failure(Reason, check_fault(Reason, Value))]), student_call(true, [on_vm_failure(Reason, true)]), student_fetch(H, _, [on_vm_failure(Reason, true)]), fail_test("Handled all calls.").',
        failAt("fetch", { outcome: "output_limit" }),
        verdict({ kind: "fail" }, "Handled all calls."),
      ],
      [
        'test(cleanup, [feedback("Cleanup failed.")]) :- once(student_call(choices(_))), student_call(true, [on_vm_failure("Wrong handler")]).',
        failAt("close", { outcome: "timeout" }),
        failureVerdict({ kind: "fail" }, "Cleanup failed."),
      ],
      [
        'test(cleanup_early, [feedback("Cleanup failed.")]) :- once(student_call(choices(_))), pass.',
        failAt("close", { outcome: "timeout" }),
        failureVerdict({ kind: "pass" }, "Cleanup failed."),
      ],
      [
        'test(cleanup_final, [feedback("Cleanup failed.")]) :- once(student_call(choices(_))).',
        failAt("close", { outcome: "timeout" }),
        failureVerdict({ kind: "fail" }, "Cleanup failed."),
      ],
      [
        'test(forged_reply) :- student_call(work, [on_vm_failure(timeout, "Wrong handler")]).',
        () => ({ outcome: "ok", payload: encode(["vm_failure", "timeout"]) }),
        failureVerdict({ kind: "fail" }, "The student VM returned an invalid reply."),
      ],
      [
        'test(invalid_term) :- student_call(one(X), [on_vm_failure(protocol_error, "Bad term.")]), X == 42.',
        (payload) => {
          const request: unknown = JSON.parse(new TextDecoder().decode(payload));
          assert.ok(Array.isArray(request));
          return request[0] === "next"
            ? {
                outcome: "ok",
                payload: encode([
                  "answer",
                  request[1],
                  "last",
                  [["list", 1], ["number", "invalid"], ["nil"]],
                  null,
                  null,
                ]),
              }
            : studentReply(payload);
        },
        verdict({ kind: "fail" }, "Bad term."),
      ],
      [
        'test(invalid_request) :- student_call(work, [on_vm_failure("Wrong handler"), on_exception("Wrong handler")]).',
        () => ({ outcome: "invalid", error: "payload too large" }),
        /expectations\.pl:\d+: error\(grader_request_error\("payload too large"\),/,
      ],
      [
        'test(caught_request) :- catch((student_call(work, [on_vm_failure("Wrong handler"), on_exception("Wrong handler")]), throw(unreachable)), error(grader_request_error("payload too large"), _), true), student_call(one(X)), X == 42.',
        failAt("open", { outcome: "invalid", error: "payload too large" }),
        verdict({ kind: "pass" }),
      ],
      [
        'test(caught_next) :- catch((student_call(choices(_)), throw(unreachable)), error(grader_request_error("next rejected"), _), true), student_call(one(X)), X == 42.',
        failAt("next", { outcome: "invalid", error: "next rejected" }),
        verdict({ kind: "pass" }),
      ],
      [
        'test(caught_fetch) :- student_call(H = 7, [handle(H)]), catch((student_fetch(H, _), throw(unreachable)), error(grader_request_error("fetch rejected"), _), true), student_fetch(H, 7).',
        failAt("fetch", { outcome: "invalid", error: "fetch rejected" }),
        verdict({ kind: "pass" }),
      ],
      [
        'test(retry_nested_close) :- once((student_call(watch(outer)),student_call(watch(inner)))), catch(student_call(true), error(grader_request_error("retry"), _), true), student_call(logged([inner,outer])).',
        failAt("close", { outcome: "invalid", error: "retry" }),
        verdict({ kind: "pass" }),
      ],
      [
        'test(retry_after_throw) :- once((student_call(choices(_)), student_call(throw_on_close(inner)))), catch(student_call(true), error(grader_request_error("retry"), _), true), student_call(true).',
        failAt("close", { outcome: "invalid", error: "retry" }, 2),
        failureVerdict({ kind: "fail" }, "The student call threw inner."),
      ],
      [
        'test(caught_close) :- catch((once(student_call(choices(_))), student_call(true), throw(unreachable)), error(grader_request_error("close rejected"), _), true), student_call(one(X)), X == 42.',
        failAt("close", { outcome: "invalid", error: "close rejected" }),
        verdict({ kind: "pass" }),
      ],
      [
        "test(early_close_rejected) :- student_call(choices(_)), pass.",
        (payload) => {
          const request: unknown = JSON.parse(new TextDecoder().decode(payload));
          assert.ok(Array.isArray(request));
          return request[0] === "close"
            ? { outcome: "invalid", error: "close rejected" }
            : studentReply(payload);
        },
        /expectations\.pl:\d+: error\(grader_request_error\("close rejected"\),/,
      ],
      ...[70000, 400000].map(
        (size): [string, (payload: Uint8Array) => CallReply, EndTestRequest] => [
          `test(oversized_request(${String(size)})) :- format(string(Text), '~${String(size)}c', [120]), catch((student_call(throw(Text)), throw(unreachable)), error(grader_request_error("payload too large"), _), true), student_call(one(X)), X == 42.`,
          studentReply,
          verdict({ kind: "pass" }),
        ],
      ),
      [
        "test(forged_grader_reply) :- catch(student_call(work), error(grader_request_error(_), _), pass).",
        () => ({ outcome: "ok", payload: encode(["grader_error", "payload too large"]) }),
        failureVerdict({ kind: "fail" }, "The student VM returned an invalid reply."),
      ],
      [
        'test(student_grader_error) :- student_call(throw(error(grader_request_error("payload too large"), student))).',
        studentReply,
        failureVerdict(
          { kind: "fail" },
          'The student call threw error(grader_request_error("payload too large"),student).',
        ),
      ],
      [
        'test(student_throw) :- student_call(throw(timeout), [on_vm_failure("Wrong handler"), on_exception(timeout, pass)]).',
        studentReply,
        verdict({ kind: "pass" }),
      ],
      [
        'test(student_throw_var) :- student_call(throw(_), [on_vm_failure("Wrong handler"), on_exception(error(instantiation_error,_), pass)]).',
        studentReply,
        verdict({ kind: "pass" }),
      ],
      [
        "test(feedback, []) :- format(string(Text), '~12000c', [120]), fail_test(Text).",
        () => assert.fail("This case makes no student calls"),
        verdict({ kind: "fail" }, "x".repeat(MAX_TEXT - 3) + "..."),
      ],
    ];
    await installCompiledCases(runtime, grader, [
      "check_fault(output_limit, Value) :- var(Value).",
      ...cases.map(([source]) => source),
    ]);

    for (const [index, [source, call, expected]] of cases.entries()) {
      const { host, requests } = testHost(call);
      const limit = source.startsWith("test(feedback,") ? 64 : payloadBytes;
      assert.deepEqual(
        await gradeSwiplCase(grader.bridge, index, host, limit),
        { ok: true },
        source,
      );
      const ended = requests.at(-1);
      if (expected instanceof RegExp) {
        assert.ok(ended?.type === "endTest" && ended.outcome.kind === "grader_error", source);
        assert.match(ended.outcome.error, expected);
      } else {
        assert.deepEqual(ended, expected, source);
      }
      if (source.startsWith("test(fetch)")) {
        assert.deepEqual(
          requests.map(({ type }) => type),
          ["beginTest", "call", "call", "call", "endTest"],
        );
      }
      if (source.startsWith("test(oversized_request")) {
        assert.deepEqual(
          requests.map(({ type }) => type),
          ["beginTest", "call", "call", "endTest"],
        );
      }
      if (
        source.startsWith("test(forged_reply)") ||
        source.startsWith("test(forged_grader_reply)") ||
        source.startsWith("test(invalid_term)")
      ) {
        assert.deepEqual(requests.at(-2), {
          type: "rejectReply",
          testId: "test",
          detail: source.startsWith("test(invalid_term)")
            ? "Invalid term in SWI-Prolog student reply."
            : "invalid SWI-Prolog student reply",
        });
      }
      student.bridge.finishStudentSession();
    }
  });
});

async function goalRunner(runtime: SwiplWasm) {
  const { grader, student, callStudent } = await bridgeInstances(runtime);
  return async (goal: string, status = "passed") => {
    try {
      assert.equal(
        grader.module.prolog.call("dp_swipl_grader:start(cases:(" + goal + "))."),
        true,
        goal,
      );
      assert.deepEqual(
        await runSwiplGrader(grader.bridge, callStudent, payloadBytes),
        [status],
        goal,
      );
      assert.equal(student.module.prolog.call("\\+ dp_swipl_student:cursor(_, _)."), true, goal);
    } finally {
      student.bridge.finishStudentSession();
    }
  };
}

function encode(message: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(message));
}

function verdict(outcome: EndTestRequest["outcome"], feedback?: string): EndTestRequest {
  return feedback === undefined
    ? { type: "endTest", testId: "test", outcome }
    : { type: "endTest", testId: "test", outcome, feedback };
}

function failureVerdict(
  outcome: EndTestRequest["outcome"],
  failureFeedback: string,
): EndTestRequest {
  return { type: "endTest", testId: "test", outcome, failureFeedback };
}

function testHost(call: (payload: Uint8Array) => CallReply) {
  const requests: GraderRequest[] = [];
  const host: GraderHost = {
    beginTest: (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true, testId: "test" });
    },
    call: (request) => {
      requests.push(request);
      return Promise.resolve(call(request.payload));
    },
    rejectReply: (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true });
    },
    endTest: (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true });
    },
  };
  return { host, requests };
}

async function installCompiledCases(
  runtime: SwiplWasm,
  grader: TestInstance,
  declarations: string[],
): Promise<void> {
  const stderr: string[] = [];
  const { module: build, bridge: compiler } = await runtime.boot(
    initialize,
    bootOptions(64 * MiB, [], stderr),
  );
  await installLibrary(build);
  build.FS.writeFile(
    "/expectations.pl",
    [":- module(expectations, []).", ":- use_module(library(grader)).", ...declarations].join("\n"),
  );
  loadCases(grader.module, grader.bridge, compileCases(build, compiler, "/expectations.pl"));
}

// Read the actual QLF source table. A byte search also finds import paths.
function assertQlfSources(module: initialize.SWIPLModule, path: string, files: string[]) {
  const expected = files
    .toSorted()
    .map((file) => "'" + file + "'")
    .join(",");
  assert.equal(
    module.prolog.call(
      "system:'$qlf_sources'('" +
        path +
        "', Entries), " +
        "findall(File, member(source(File,_), Entries), Files), msort(Files, [" +
        expected +
        "]).",
    ),
    true,
    path,
  );
}

function compileCases(
  module: initialize.SWIPLModule,
  bridge: SwiplBridgeModule,
  script: string,
  compileOnly: string[] = [],
  include: string[] = [],
) {
  const paths = include.map((_, i) => "/dp/include-" + String(i) + ".qlf");
  const result = JSON.parse(
    new TextDecoder().decode(
      bridge.compileBuild(
        encode([script, compileOnly, include, "/dp/compiled_grader.pl", paths]),
        payloadBytes,
      ),
    ),
  ) as unknown;
  assert.ok(Array.isArray(result) && result[0] === "ok", JSON.stringify(result));
  return ["/dp/compiled_grader.qlf", ...paths].map((path) => ({
    path,
    bytes: module.FS.readFile(path),
  }));
}

function installCases(module: initialize.SWIPLModule, cases: ReturnType<typeof compileCases>) {
  for (const { path, bytes } of cases) module.FS.writeFile(path, bytes);
  return encode(cases.map(({ path }) => path));
}

function loadCases(
  module: initialize.SWIPLModule,
  bridge: SwiplBridgeModule,
  cases: ReturnType<typeof compileCases>,
): void {
  bridge.loadGraderCases(installCases(module, cases));
}

async function bridgeInstances(runtime: SwiplWasm, limit = payloadBytes, memoryBytes = 64 * MiB) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const options = bootOptions(memoryBytes, stdout, stderr);
  const [grader, student] = await Promise.all([
    runtime.boot(initialize, options),
    runtime.boot(initialize, options),
  ]);
  await Promise.all([
    installLibrary(grader.module),
    installLibrary(student.module, "student_bridge"),
  ]);
  student.module.FS.writeFile(
    "/solution.pl",
    [
      ":- module(solution, []).",
      ":- use_module(library(clpfd)).",
      ":- dynamic cleaned/0.",
      ":- dynamic hook_ran/0.",
      "one(42).",
      "tricky(ok).",
      "tricky(_) :- fail.",
      "choices(1).",
      "choices(2).",
      "alias(X, X).",
      "watched(X) :- setup_call_cleanup(true, choices(X), assertz(cleaned)).",
      ":- dynamic log_entry/1.",
      "watch(Name) :- setup_call_cleanup(true, choices(_), assertz(log_entry(Name))).",
      "logged(Names) :- findall(N, retract(log_entry(N)), Names).",
      "throw_on_close(Name) :- setup_call_cleanup(true, choices(_), throw(Name)).",
      "raises :- throw(dp_test_exception(3)).",
      "raises_at_close(X) :- setup_call_cleanup(true, choices(X), throw(cleanup_problem)).",
      "attributed(X) :- X in 1..5.",
      "model(pair(X,Y)) :- X in 1..3, Y #= X+1.",
      "with_attr(pair(X,X), pair(X,_)) :- put_attr(X, solution, marker).",
      "attr_unify_hook(marker, _) :- assertz(hook_ran), fail.",
      "fake_handle('$dp_handle'(_, 0)).",
      "save(File, Text) :- setup_call_cleanup(open(File, write, S, [encoding(utf8)]), format(S, '~s', [Text]), close(S)).",
      "restore(File, Text) :- read_file_to_string(File, Text, [encoding(utf8)]).",
      "big_text(Text) :- format(string(Text), '~70000c', [120]).",
      "terms(dp_test_atom, dp_test_functor(1, a), dp_test_new_atom, dp_test_functor(7),",
      "      '$dp_unknown_atom'(\"collision\")).",
      "term_roundtrip(dp_test_new_atom, dp_test_functor(7), '$dp_unknown_atom'(\"collision\")).",
      "dict_known(report{key:X, 7:X, nested:Nested, tag:Tag, tail:Y}) :- dict_create(Nested, Tag, [key-Y]).",
      "dict_unknown(dp_test_dict_tag{dp_test_dict_key:X, key:X, 7:[ok]}).",
      "dict_unknown_key(report{dp_test_dict_key:5}).",
      "dict_unknown_tag(dp_test_dict_tag{key:6}).",
      "dict_collision('$dp_unknown_dict'(tag, [key-7])).",
      "dict_model(model{first:X, second:X}, model{first:X, second:_}) :- put_attr(X, solution, marker).",
      "list_value([1,2,3]).",
      "large_list(N, List) :- length(List, N), maplist(=(0), List).",
      "wide(N, Term) :- length(Args, N), maplist(=(a), Args), compound_name_arguments(Term, wide, Args).",
      "deep(0, leaf) :- !.",
      "deep(N, node(Inner)) :- Next is N-1, deep(Next, Inner).",
    ].join("\n"),
  );
  assert.equal(
    student.module.prolog.call("dp_swipl_student:load_submission('/solution.pl')."),
    true,
    stderr.join("\n"),
  );

  grader.module.FS.writeFile(
    "/cases.pl",
    [
      ":- module(cases, []).",
      ":- use_module(library(grader)).",
      "det :- student_call(one(X)), X == 42.",
      "qualified :- student_call(solution:one(X)), X == 42.",
      "first_answer_only :- student_call(tricky(X)), X == ok.",
      "all :- findall(X, student_call(choices(X)), Xs), Xs == [1, 2].",
      "alias :- student_call(alias(X, Y)), var(X), X == Y.",
      "ignored :- student_call(alias(X, Y), [ignore(Y)]), var(X), var(Y), X \\== Y.",
      "cut :- once(student_call(watched(X))), X == 1, student_call(cleaned).",
      "exhausted :- student_call(fail).",
      "throws :- catch(student_call(raises), dp_test_exception(3), true).",
      "handler :- student_call(raises, [on_exception(Error, check_exception(Value, Error))]), Value == 3.",
      "require_handler :- require(system:fail, check_exception(Value, dp_test_exception(3))), Value == 3.",
      "check_exception(Value, dp_test_exception(Value)).",
      "ignored_attributed :- student_call(attributed(X), [ignore(X)]), var(X).",
      "handle_branches :-",
      "    student_call(X = Y, [handle(X), handle(Y)]),",
      "    findall(V-W-Y, (student_call((member(X, [1,2]), V = X)), student_fetch(Y, W)),",
      "            [1-1-Saved1, 2-2-Saved2]),",
      "    student_fetch(Saved1, 1), student_fetch(Saved2, 2), student_call((X == Y, var(Y))),",
      "    \\+ (student_call(X = 99), fail), student_call(var(Y)),",
      "    once(student_call(member(X, [7,8]))), student_fetch(Y, 7).",
      "handle_merge :-",
      "    student_call(A = B, [handle(A), handle(B)]),",
      "    student_call(C = D, [handle(C), handle(D)]),",
      "    findall(B-D, student_call(A = C), [B1-D1]),",
      "    student_call(B1 = 9), student_fetch(D1, 9), student_call((var(B), var(D), B \\== D)),",
      "    student_call(A = C), student_call(C = 17), student_fetch(B, 17), student_fetch(D, 17).",
      "handle_chain :-",
      "    student_call((A = a, var(B)), [handle(A), handle(B)]),",
      "    student_call((C = c, var(D)), [handle(C), handle(D)]),",
      "    student_call((E = e, var(F)), [handle(E), handle(F)]),",
      "    student_call(D = B), student_call(F = B), student_call(D = 9),",
      "    student_call(Values = [A,B,C,D,E,F]), Values == [a,9,c,9,e,9].",
      "handle_detach :-",
      "    student_call((A = B, B = C), [handle(A), detached(B), detached(C)]),",
      "    student_call(B = 3), student_fetch(C, 3), student_call(var(A)),",
      "    detach(A, Copy), student_call(Copy = 4), student_fetch(Copy, 4), student_call(var(A)).",
      "handle_clpfd :-",
      "    student_call(model(M), [handle(M)]),",
      "    student_fetch(M, pair(L,R), [handle(L), handle(R)]),",
      "    student_call(clpfd:fd_dom(L, Dom)), Dom == '..'(1,3),",
      "    student_call(L = 2), student_fetch(R, 3), student_fetch(M, pair(2,3)).",
      "handle_cycle :-",
      "    student_call(A = node(A), [handle(A)]),",
      "    student_fetch(A, node(B), [handle(B)]), student_call(same_term(A, B)).",
      "handle_fetch :-",
      "    student_call(with_attr(A,B), [handle(A), handle(B)]),",
      "    student_fetch(A, pair(X,X), [handle(X)]),",
      "    \\+ student_fetch(B, pair(Y,Y), [handle(Y)]),",
      "    student_fetch(A, pair(_,_)), \\+ student_fetch(A, pair(1,_)),",
      "    student_call(\\+ hook_ran), student_call(var(X)).",
      "escaped_handle :- student_call(fake_handle(X)),",
      "                  X = '$dp_escaped_term'(\"$dp_handle\", [Var, 0]), var(Var),",
      "                  student_call(fake_handle(X)).",
      'file_io :- student_call(save("/notes.txt", "árvíz 🌻")),',
      '           student_call(restore("/notes.txt", Text)),',
      '           Text == "árvíz 🌻".',
      "big_reply :- student_call(big_text(_Text)).",
      "terms :- student_call(terms(A, B, C, D, E)),",
      "         A == dp_test_atom, B == dp_test_functor(1, a),",
      "         C == '$dp_unknown_atom'(\"dp_test_new_atom\"),",
      "         D == '$dp_unknown_functor'(\"dp_test_functor\", [7]),",
      '         E == \'$dp_escaped_term\'("$dp_unknown_atom", ["collision"]),',
      '         \\+ (current_atom(Atom), atom_string(Atom, Text), Text == "dp_test_new_atom"),',
      "         student_call(term_roundtrip(C, D, E)).",
      "dicts :- student_call(dict_known(D)),",
      "         D = report{key:A, 7:B, nested:N, tag:T, tail:C},",
      "         dict_pairs(N, NTag, [key-E]), var(A), A == B, var(C), C == E, var(T), T == NTag,",
      "         student_call(dict_known(D)).",
      "unknown_dicts :- student_call(dict_unknown(D)),",
      "         D = '$dp_unknown_dict'('$dp_unknown_atom'(\"dp_test_dict_tag\"), [7-[ok], '$dp_unknown_atom'(\"dp_test_dict_key\")-A, key-B]),",
      "         var(A), A == B, student_call(dict_unknown(D)),",
      "         student_call(dict_unknown_key(K)),",
      "         K == '$dp_unknown_dict'(report, ['$dp_unknown_atom'(\"dp_test_dict_key\")-5]), student_call(dict_unknown_key(K)),",
      "         student_call(dict_unknown_tag(T)),",
      "         T == '$dp_unknown_dict'('$dp_unknown_atom'(\"dp_test_dict_tag\"), [key-6]), student_call(dict_unknown_tag(T)),",
      "         student_call(dict_collision(C)),",
      "         C == '$dp_escaped_term'(\"$dp_unknown_dict\", [tag, [key-7]]), student_call(dict_collision(C)),",
      '         \\+ (current_atom(Atom), atom_string(Atom, Text), memberchk(Text, ["dp_test_dict_tag", "dp_test_dict_key"])).',
      "handle_dict :- student_call(dict_model(H,J), [handle(H), handle(J)]),",
      "         student_fetch(H, model{first:X, second:X}, [handle(X)]),",
      "         \\+ student_fetch(J, model{first:Y, second:Y}, [handle(Y)]),",
      "         \\+ student_fetch(H, model{first:1, second:_}), \\+ student_fetch(H, model{first:_}),",
      "         \\+ student_fetch(H, other{first:_, second:_}),",
      "         student_call((var(X), \\+ hook_ran)).",
      "handle_list :- student_call(list_value(H), [handle(H)]),",
      "         student_fetch(H, [1|Tail], [handle(Tail)]), student_fetch(Tail, [2,3]).",
      "large_terms :- student_call(large_list(12000,List)), length(List,12000),",
      "         functor(_,wide,100), student_call(wide(100,Wide)), compound_name_arity(Wide,wide,100),",
      "         student_call(deep(9999,Deep)), student_call(deep(9999,Deep)).",
    ].join("\n"),
  );
  assert.equal(grader.module.prolog.call("use_module('/cases.pl')."), true, stderr.join("\n"));
  return {
    student,
    grader,
    callStudent: (request: Uint8Array) =>
      Promise.resolve(callSwiplStudent(student.bridge, request, limit)),
  };
}

async function installLibrary(module: initialize.SWIPLModule, name = "grader"): Promise<void> {
  module.FS.mkdir("/dp");
  module.FS.writeFile(
    "/dp/" + name + ".qlf",
    await readFile(new URL("../dist/" + name + ".qlf", import.meta.url)),
  );
  assert.equal(
    module.prolog.call(
      "asserta(user:file_search_path(library, '/dp')), use_module('/dp/" + name + ".qlf', []).",
    ),
    true,
  );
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
