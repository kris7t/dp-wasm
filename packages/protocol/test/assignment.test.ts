import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_LIMITS,
  ManifestError,
  parseAssignmentManifest,
  parseMemorySize,
} from "@dp-wasm/protocol";

const minimal = {
  runtime: "popcorn",
  submission: { fileName: "solution.exs" },
  graders: [{ name: "hidden", file: "hidden.exs", visibility: "hidden" }],
};

void describe("parseMemorySize", () => {
  void it("parses units", () => {
    assert.equal(parseMemorySize("256M"), 256 * 1024 * 1024);
    assert.equal(parseMemorySize("2g"), 2 * 1024 ** 3);
    assert.equal(parseMemorySize("64K"), 64 * 1024);
    assert.equal(parseMemorySize(4096), 4096);
  });

  void it("rejects garbage", () => {
    assert.throws(() => parseMemorySize("lots"), ManifestError);
    assert.throws(() => parseMemorySize(-1), ManifestError);
  });
});

void describe("parseAssignmentManifest", () => {
  void it("fills in defaults", () => {
    const manifest = parseAssignmentManifest(minimal);
    assert.deepEqual(manifest.limits, DEFAULT_LIMITS);
    assert.equal(manifest.submission.maxBytes, 100_000);
  });

  void it("parses limits", () => {
    const manifest = parseAssignmentManifest({
      ...minimal,
      limits: { testTimeoutMs: 500, graderTimeoutMs: 5_000, memory: "128M" },
    });
    assert.equal(manifest.limits.testTimeoutMs, 500);
    assert.equal(manifest.limits.graderTimeoutMs, 5_000);
    assert.equal(manifest.limits.memoryBytes, 128 * 1024 * 1024);
  });

  void it("reports the offending field", () => {
    assert.throws(() => parseAssignmentManifest({ ...minimal, runtime: "" }), /runtime/);
    assert.throws(
      () => parseAssignmentManifest({ ...minimal, limits: { testTimeout: 1 } }),
      /testTimeout/,
    );
    assert.throws(
      () =>
        parseAssignmentManifest({
          ...minimal,
          graders: [{ name: "a", file: "a.exs", visibility: "secret" }],
        }),
      /graders\[0\]\.visibility/,
    );
    assert.throws(() => parseAssignmentManifest({ ...minimal, graders: [] }), /at graders/);
  });
});
