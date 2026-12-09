import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BeginTestRequest, GraderHost } from "@dp-wasm/core";

import { handleGraderEvent } from "../src/grader-bridge.ts";

const target = { pid: 1 };

function recordingHost(): { host: GraderHost; begun: BeginTestRequest[] } {
  const begun: BeginTestRequest[] = [];
  const unexpected = () => Promise.reject(new Error("unexpected request"));
  const host: GraderHost = {
    beginTest: (request) => {
      begun.push(request);
      return Promise.resolve({ ok: true, testId: "t1" });
    },
    call: unexpected,
    rejectReply: unexpected,
    endTest: unexpected,
  };
  return { host, begun };
}

function beginTest(fields: Record<string, unknown>): Record<string, unknown> {
  return { type: "beginTest", id: 7, reply_to: target, name: "adds", max_score: 2, ...fields };
}

void describe("handleGraderEvent", () => {
  void it("passes a beginTest on in the core's terms, with durations parsed", async () => {
    const { host, begun } = recordingHost();
    const response = await handleGraderEvent(
      host,
      beginTest({ required: 1, timeout: "500ms", grader_timeout: 2000 }),
      1024,
    );
    assert.deepEqual(response, { target, reply: { id: 7, ok: true, test_id: "t1" } });
    assert.deepEqual(begun, [
      {
        type: "beginTest",
        name: "adds",
        maxScore: 2,
        required: 1,
        timeoutMs: 500,
        graderTimeoutMs: 2000,
      },
    ]);
  });

  void it("refuses a beginTest outside the core's limits before the host sees it", async () => {
    const { host, begun } = recordingHost();
    for (const fields of [{ required: 3 }, { max_score: 2e6 }, { name: "x".repeat(501) }]) {
      const response = await handleGraderEvent(host, beginTest(fields), 1024);
      assert.ok(response !== null);
      assert.equal(response.reply["ok"], false);
      assert.match(String(response.reply["error"]), /^invalid request: /);
    }
    assert.deepEqual(begun, []);
  });
});
