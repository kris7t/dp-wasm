import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import { runSwiplGrader, type SwiplBridgeModule } from "@dp-wasm/runtime-swipl";

const encode = (message: unknown) => new TextEncoder().encode(JSON.stringify(message));
type Exchange = [request: unknown[], reply: unknown[]];

// Script the foreign calls so we can exercise states a correct Prolog
// engine would never produce, including a premature successful return.
async function replay(exchanges: Exchange[], result: unknown[] = ["passed"]) {
  let index = 0;
  let stops = 0;
  const event = () => {
    const next = exchanges[index];
    return encode(next ? ["call", next[0]] : ["done", result]);
  };
  const unused = () => assert.fail("unexpected foreign call");
  const grader: SwiplBridgeModule = {
    firstGraderEvent: event,
    resumeGrader(reply) {
      assert.deepEqual(reply, encode(exchanges[index]?.[1]));
      index++;
      return event();
    },
    stopGrader() {
      stops++;
    },
    answerLanguage: unused,
    compileBuild: unused,
    compileSubmission: unused,
    loadSubmission: unused,
    finishStudentSession: unused,
    validateGrader: unused,
    loadGraderCases: unused,
    startGraderCase: unused,
    stepStudent: unused,
  };
  try {
    return await runSwiplGrader(
      grader,
      (request) => {
        const current = exchanges[index];
        assert.ok(current);
        assert.deepEqual(request, encode(current[0]));
        return Promise.resolve(encode(current[1]));
      },
      65536,
    );
  } finally {
    assert.equal(stops, 1);
  }
}

function open(width: number, status: "more" | "last"): Exchange[] {
  const vars = Array.from({ length: width }, (_, i) => ["var", i]);
  const slots = vars.map((_, i) => [i, "live"]);
  return [
    [
      ["open", [["compound", "source", width], ...vars], slots, []],
      ["opened", 0],
    ],
    [
      ["next", 0],
      ["answer", 0, status, [["nil"]], 1, null],
    ],
  ];
}

void describe("SWI-Prolog bridge histories", () => {
  void it("validates fetch captures and snapshot widths after extending a group", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 12 }), fc.nat(8), async (width, count) => {
        const vars = Array.from({ length: count + 1 }, (_, i) => ["var", i]);
        const slots = vars.map((_, i) => [i, i === count ? "live" : "value"]);
        const pattern = [["compound", "row", vars.length], ...vars];
        const fetch = ["fetch", 1, width - 1, pattern, slots];
        const matched = (n: number) => {
          const values =
            n === 0
              ? [["nil"]]
              : [["list", n], ...Array.from({ length: n }, () => ["nil"]), ["nil"]];
          return ["matched", values, 2, null];
        };
        const prefix = open(width, "last");
        const extended: Exchange[] = [...prefix, [fetch, matched(count)]];
        const read = (snapshot: number, slot: number): Exchange => [
          ["fetch", snapshot, slot, [["nil"]], []],
          ["mismatch"],
        ];
        assert.deepEqual(await replay([...extended, read(2, width)]), ["passed"]);
        await assert.rejects(replay([...extended, read(2, width + 1)]), /unknown handle slot/);
        await assert.rejects(replay([...extended, read(1, width)]), /unknown handle slot/);
        await assert.rejects(replay([...extended, read(3, 0)]), /unknown snapshot/);
        await assert.rejects(
          replay([...prefix, [fetch, matched(count + 1)]]),
          /wrong number of bindings/,
        );
        if (count > 0) {
          await assert.rejects(
            replay([...prefix, [fetch, matched(count - 1)]]),
            /wrong number of bindings/,
          );
        }
      }),
      { numRuns: 30 },
    );
  });

  void it("requires a closed cursor on ordinary completion and permits leftovers on grader error", async () => {
    const pending = open(1, "more");
    for (const result of [["passed"], ["failed"], ["case", 1, ["pass"], null, null, null]]) {
      await assert.rejects(replay(pending, result), /left student cursors open/);
      assert.deepEqual(
        await replay(
          [
            ...pending,
            [
              ["close", 0],
              ["closed", 0],
            ],
          ],
          result,
        ),
        result,
      );
    }
    const error = ["case", 1, ["grader_error", "close rejected"], null, null, null];
    assert.deepEqual(await replay(pending, error), error);
  });
});
