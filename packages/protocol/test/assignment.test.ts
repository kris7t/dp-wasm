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
    assert.equal(parseMemorySize(4096), 4096);
    assert.equal(parseMemorySize("256 MiB"), 256 * 1024 ** 2);
    assert.equal(parseMemorySize("1.5 GB"), 1_500_000_000);
  });

  void it("rejects garbage", () => {
    assert.throws(() => parseMemorySize("lots"), ManifestError);
    assert.throws(() => parseMemorySize("64 MB extra"), ManifestError);
    assert.throws(() => parseMemorySize("0 MiB"), ManifestError);
    assert.throws(() => parseMemorySize("256M"), ManifestError);
    assert.throws(() => parseMemorySize("1 iB"), ManifestError);
    assert.throws(() => parseMemorySize("1 EiB"), ManifestError);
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
      limits: {
        compileTimeout: "1.5s",
        loadTimeout: "0.5 min",
        testTimeout: "500ms",
        graderTimeout: 5_000,
        jobTimeout: "2 minutes",
        memory: "128 MiB",
      },
    });
    assert.equal(manifest.limits.compileTimeoutMs, 1_500);
    assert.equal(manifest.limits.loadTimeoutMs, 30_000);
    assert.equal(manifest.limits.testTimeoutMs, 500);
    assert.equal(manifest.limits.graderTimeoutMs, 5_000);
    assert.equal(manifest.limits.jobTimeoutMs, 120_000);
    assert.equal(manifest.limits.memoryBytes, 128 * 1024 * 1024);
  });

  void it("reports the offending field", () => {
    assert.throws(() => parseAssignmentManifest({ ...minimal, runtime: "" }), /runtime/);
    assert.throws(
      () => parseAssignmentManifest({ ...minimal, limits: { testTimeoutSeconds: 1 } }),
      /testTimeoutSeconds/,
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

  void it("rejects suffixed keys and invalid timeouts", () => {
    assert.throws(
      () => parseAssignmentManifest({ ...minimal, limits: { testTimeoutMs: 1 } }),
      /testTimeoutMs/,
    );
    for (const testTimeout of ["1", "", "2 elephants", "0s", "-1s", "9999999999999999s", 0, 0.5]) {
      assert.throws(
        () => parseAssignmentManifest({ ...minimal, limits: { testTimeout } }),
        /testTimeout/,
      );
    }
  });
});
