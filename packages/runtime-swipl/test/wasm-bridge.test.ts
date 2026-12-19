import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { callSwiplStudent, gradeSwiplCase, runSwiplGrader } from "@dp-wasm/runtime-swipl";
import { handleGoal, term } from "./generators.ts";
import {
  bootOptions,
  bridgeInstances,
  encode,
  failureVerdict,
  installCompiledCases,
  installLibrary,
  MiB,
  payloadBytes,
  runtime,
  testHost,
} from "./wasm-fixtures.ts";

void describe("SWI-Prolog Wasm student calls and term transfer", () => {
  void it("preserves student choice points, cut cleanup, and binding identity", async () => {
    const { grader, student, callStudent } = await bridgeInstances();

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
    const { grader, callStudent } = await bridgeInstances();
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:terms)."), true);
    assert.deepEqual(await runSwiplGrader(grader.bridge, callStudent, payloadBytes), ["passed"]);
  });

  void it("transfers dicts with shared variables and matches kept dicts without unification", async () => {
    const { grader, callStudent } = await bridgeInstances();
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
    const { grader, student, callStudent } = await bridgeInstances(limit, 256 * MiB);
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:large_terms)."), true);
    assert.deepEqual(await runSwiplGrader(grader.bridge, callStudent, limit), ["passed"]);
    await installCompiledCases(grader, [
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
    const { grader } = await bridgeInstances();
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
        Promise.resolve(new TextEncoder().encode(requests++ === 0 ? '["opened",0]' : reply));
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
    const { grader, student, callStudent } = await bridgeInstances();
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
    const { grader, student, callStudent } = await bridgeInstances();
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
    const run = await goalRunner();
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
    const run = await goalRunner();
    await fc.assert(
      fc.asyncProperty(handleGoal, (goal) => run(goal)),
      { numRuns: 50 },
    );
  });

  void it("enumerates the same answers and choice points as local member/2", async () => {
    const run = await goalRunner();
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
    const { grader, student, callStudent } = await bridgeInstances();
    assert.equal(grader.module.prolog.call("dp_swipl_grader:start(cases:file_io)."), true);
    assert.deepEqual(await runSwiplGrader(grader.bridge, callStudent, payloadBytes), ["passed"]);
    assert.equal(student.module.FS.readFile("/notes.txt", { encoding: "utf8" }), "árvíz 🌻");
    assert.equal(grader.module.FS.analyzePath("/notes.txt").exists, false);
  });

  void it("bounds a Wasm reply before copying it out and leaves the foreign query closed", async () => {
    const { grader, student, callStudent } = await bridgeInstances();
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
    const { student } = await bridgeInstances();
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
});

async function goalRunner() {
  const { grader, student, callStudent } = await bridgeInstances();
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
