import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EndTestRequest } from "@dp-wasm/core";
import { callSwiplStudent, gradeSwiplCase } from "@dp-wasm/runtime-swipl";
import {
  bridgeInstances,
  failureVerdict,
  installCompiledCases,
  payloadBytes,
  testHost,
  verdict,
} from "./wasm-fixtures.ts";

type Expectation = [source: string, expected: EndTestRequest | RegExp, rejection?: string];

const attributed = "the reply contains an attributed variable that cannot be transferred by value";
const cyclic = "the reply contains a cyclic term that cannot be transferred by value";

const determinism: Expectation[] = [
  ["test(short_form) :- student_call(one(X)), X == 42.", verdict({ kind: "pass" })],
  ["test(short_form_fails) :- fail.", failureVerdict({ kind: "fail" }, "The test body failed.")],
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
  ["test(check_once, [true(once(student_call(tricky(ok))))]) :- true.", verdict({ kind: "pass" })],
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
];

const localPredicates: Expectation[] = [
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
];

const cleanupAndHandles: Expectation[] = [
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
      ["student_call(true, [on_exception(pass), on_exception(fail)])", "student_operation_options"],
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
];

const answerCollection: Expectation[] = [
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
];

const exceptions: Expectation[] = [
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
];

const transferFailures: Expectation[] = [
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
  ["test(wildcard) :- findall(ok, student_call(attributed(_)), [ok]).", verdict({ kind: "pass" })],
];

const errorHandlers: Expectation[] = [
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
];

const requirements: Expectation[] = [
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
];

const scoresAndFeedback: Expectation[] = [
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

void describe("SWI-Prolog Wasm expectations and feedback", () => {
  void it("evaluates compiled expectations and reports feedback through GraderHost", async () => {
    const { grader, student } = await bridgeInstances();
    // Compile one script so related cases can test state carried across calls.
    const tests = [
      ...determinism,
      ...localPredicates,
      ...cleanupAndHandles,
      ...answerCollection,
      ...exceptions,
      ...transferFailures,
      ...errorHandlers,
      ...requirements,
      ...scoresAndFeedback,
    ];
    await installCompiledCases(grader, [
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
});
