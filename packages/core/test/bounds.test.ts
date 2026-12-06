import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { maxMessageBytes } from "@dp-wasm/core";

void describe("maxMessageBytes", () => {
  const limits = { payloadBytes: 3_000, graderArtifactBytes: 30_000, outputBytes: 1 };

  void it("leaves room for compiled graders in grader host processes only", () => {
    const { student, grader } = maxMessageBytes(limits);
    // As base64: 4 bytes for every 3.
    assert.equal(grader - student, 40_000 - 4_000);
  });

  void it("leaves room for payloads larger than compiled graders", () => {
    const { student, grader } = maxMessageBytes({ ...limits, graderArtifactBytes: 300 });
    assert.equal(grader, student);
  });
});
