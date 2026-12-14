import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import { type GraderHost, type GraderRequest, MAX_TEXT } from "@dp-wasm/core";
import { simulate } from "../../core/test/simulation.ts";
import { handleGraderEvent } from "../src/grader-bridge.ts";
import { compileGrader } from "../src/runner.ts";

const target = { pid: 1 };
const envelope = { id: 7, reply_to: target };

function recordingHost() {
  const requests: GraderRequest[] = [];
  const host: GraderHost = {
    beginTest: (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true, testId: "t1" });
    },
    call: (request) => {
      requests.push(request);
      return Promise.resolve({ outcome: "ok", payload: request.payload });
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

void describe("handleGraderEvent", () => {
  void it("parses settings at compilation and starts the test by index alone", async () => {
    const request = compileGrader({ source: "g", fileName: "g", include: [] });
    const fields = {
      name: "adds",
      max_score: 2,
      required: 1,
      timeout: "500ms",
      grader_timeout: 2000,
    };
    const plan = request.reply.parse({ ok: true, artifact: "", tests: [fields] });
    assert.ok(plan.ok);
    assert.deepEqual(plan.tests, [
      { name: "adds", maxScore: 2, required: 1, timeoutMs: 500, graderTimeoutMs: 2000 },
    ]);
    const { host, requests } = recordingHost();
    const begin = { ...envelope, type: "beginTest", index: 0 };
    const response = await handleGraderEvent(host, begin, 1024);
    assert.deepEqual(response, { target, reply: { id: 7, ok: true, test_id: "t1" } });
    for (const extra of [
      { index: -1 },
      { index: 0.5 },
      { index: undefined },
      ...Object.keys(fields).map((key) => ({ [key]: 1 })),
    ]) {
      const bad = await handleGraderEvent(host, { ...begin, ...extra }, 1024);
      assert.equal(bad?.reply["ok"], false);
    }
    assert.deepEqual(requests, [{ type: "beginTest", index: 0 }]);
  });

  void it("keeps the original id, target and bytes when calls complete out of order", async () => {
    const call = fc.record({ bytes: fc.uint8Array({ maxLength: 64 }), delay: fc.nat(4) });
    await fc.assert(
      fc.asyncProperty(
        fc.array(call, { minLength: 2, maxLength: 8 }),
        fc.nat(),
        async (calls, seed) => {
          await simulate(seed, async (clock) => {
            const { host } = recordingHost();
            host.call = async ({ testId, payload }) => {
              const item = calls[Number(testId)];
              assert.ok(item);
              assert.deepEqual(payload, item.bytes);
              await new Promise<void>((resolve) => {
                clock.after(item.delay, resolve);
              });
              return { outcome: "ok", payload: payload.slice().reverse() };
            };
            await Promise.all(
              calls.map(async ({ bytes }, id) => {
                const pid = { pid: id };
                const result = await handleGraderEvent(
                  host,
                  {
                    type: "call",
                    id,
                    reply_to: pid,
                    test_id: String(id),
                    payload: Buffer.from(bytes).toString("base64"),
                  },
                  bytes.length,
                );
                assert.equal(result?.target, pid);
                assert.deepEqual(result.reply, {
                  id,
                  outcome: "ok",
                  payload: Buffer.from(bytes).reverse().toString("base64"),
                });
              }),
            );
          });
        },
      ),
    );
  });

  void it("rejects malformed or oversized calls before dispatch and bounds reported text", async () => {
    const { host, requests } = recordingHost();
    const event = { ...envelope, test_id: "t" };
    for (const payload of ["!", "AQI="]) {
      const result = await handleGraderEvent(host, { ...event, type: "call", payload }, 1);
      assert.equal(result?.reply["outcome"], "invalid");
    }
    const long = "x".repeat(MAX_TEXT + 1);
    await handleGraderEvent(host, { ...event, type: "rejectReply", detail: long }, 1);
    await handleGraderEvent(
      host,
      { ...event, type: "endTest", feedback: long, outcome: { kind: "grader_error", error: long } },
      1,
    );
    assert.equal(requests.length, 2);
    const [reject, end] = requests;
    assert.ok(
      reject?.type === "rejectReply" &&
        end?.type === "endTest" &&
        end.outcome.kind === "grader_error",
    );
    assert.equal(reject.testId, "t");
    assert.equal(reject.detail.length, 1000);
    assert.equal(end.testId, "t");
    assert.equal(end.feedback?.length, MAX_TEXT);
    assert.equal(end.outcome.error.length, MAX_TEXT);
  });
});
