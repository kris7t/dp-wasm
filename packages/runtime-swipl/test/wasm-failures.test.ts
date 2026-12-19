import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_TEXT, type CallReply, type EndTestRequest } from "@dp-wasm/core";
import { callSwiplStudent, gradeSwiplCase } from "@dp-wasm/runtime-swipl";
import {
  bridgeInstances,
  encode,
  failureVerdict,
  installCompiledCases,
  payloadBytes,
  testHost,
  verdict,
} from "./wasm-fixtures.ts";

void describe("SWI-Prolog Wasm failure handling", () => {
  void it("handles terminal VM failures separately from student exceptions", async () => {
    const { grader, student } = await bridgeInstances();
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
    const cases: [
      source: string,
      call: (payload: Uint8Array) => CallReply,
      expected: EndTestRequest | RegExp,
    ][] = [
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

      // Failures during enumeration, fetch and cleanup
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

      // Malformed replies and rejected requests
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

      // Nested cleanup and retries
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

      // Student exceptions that resemble bridge errors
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
    await installCompiledCases(grader, [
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
