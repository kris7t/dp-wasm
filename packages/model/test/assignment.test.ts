import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_ISOLATION,
  DEFAULT_LIMITS,
  ManifestError,
  parseAssignmentManifest,
  parseByteSize,
} from "@dp-wasm/model";

const minimal = {
  runtime: "popcorn",
  submission: { fileName: "solution.exs" },
  graders: [{ name: "hidden", file: "hidden.exs", visibility: "hidden" }],
};

void describe("parseByteSize", () => {
  void it("parses units", () => {
    assert.equal(parseByteSize(4096), 4096);
    assert.equal(parseByteSize("256 MiB"), 256 * 1024 ** 2);
    assert.equal(parseByteSize("1.5 GB"), 1_500_000_000);
  });

  void it("rejects garbage", () => {
    assert.throws(() => parseByteSize("lots"), ManifestError);
    assert.throws(() => parseByteSize("64 MB extra"), ManifestError);
    assert.throws(() => parseByteSize("0 MiB"), ManifestError);
    assert.throws(() => parseByteSize("256M"), ManifestError);
    assert.throws(() => parseByteSize("1 iB"), ManifestError);
    assert.throws(() => parseByteSize("1 EiB"), ManifestError);
    assert.throws(() => parseByteSize(-1), ManifestError);
  });
});

void describe("parseAssignmentManifest", () => {
  void it("fills in defaults", () => {
    const manifest = parseAssignmentManifest(minimal);
    assert.deepEqual(manifest.limits, DEFAULT_LIMITS);
    assert.deepEqual(manifest.isolation, DEFAULT_ISOLATION);
    assert.equal(manifest.submission.maxBytes, 100_000);
  });

  void it("parses a grader's minimum score, in points or as a percentage", () => {
    const minScore = (value: unknown) =>
      parseAssignmentManifest({
        ...minimal,
        graders: [{ ...minimal.graders[0], minScore: value }],
      }).graders[0]?.minScore;
    assert.equal(minScore(undefined), undefined);
    assert.deepEqual(minScore(10), { kind: "points", points: 10 });
    assert.deepEqual(minScore(2.5), { kind: "points", points: 2.5 });
    assert.deepEqual(minScore("40%"), { kind: "percent", percent: 40 });
    assert.deepEqual(minScore(" 33.3 % "), { kind: "percent", percent: 33.3 });
    assert.deepEqual(minScore("100%"), { kind: "percent", percent: 100 });
    // As exact as scores: to a micropoint, or a millionth of a percent.
    assert.deepEqual(minScore(0.000001), { kind: "points", points: 0.000001 });
    assert.deepEqual(minScore("12.345678%"), { kind: "percent", percent: 12.345678 });
    for (const invalid of [
      0,
      -1,
      2e6,
      1e-10,
      1 / 3,
      "0%",
      "101%",
      "40",
      "40 points",
      "%",
      ".5%",
      "1e2%",
      "12.3456789%",
      true,
    ]) {
      // Saying what a minimum score must be, whichever form it fails in.
      assert.throws(
        () => minScore(invalid),
        (error) =>
          error instanceof ManifestError &&
          error.message.includes(`invalid minimum score: ${String(invalid)} (`),
        String(invalid),
      );
    }
  });

  void it("hides a grader unless it says otherwise", () => {
    const manifest = parseAssignmentManifest({
      ...minimal,
      graders: [
        { name: "unsaid", file: "a.exs" },
        { name: "public", file: "b.exs", visibility: "public" },
      ],
    });
    assert.deepEqual(
      manifest.graders.map((g) => g.visibility),
      ["hidden", "public"],
    );
  });

  void it("applies what is for all graders to each", () => {
    const manifest = parseAssignmentManifest({
      ...minimal,
      allGraders: { include: ["lib/a.ex"], compileOnly: ["lib/ref.ex"], minScore: "40%" },
      graders: [
        { name: "plain", file: "plain.exs" },
        { name: "own", file: "own.exs", include: ["lib/b.ex"], compileOnly: ["x.ex"], minScore: 5 },
        { name: "none", file: "none.exs", minScore: null },
      ],
    });
    assert.deepEqual(
      manifest.graders.map((g) => [g.name, g.include, g.compileOnly, g.minScore]),
      [
        // The lists for all graders first, then the grader's own.
        ["plain", ["lib/a.ex"], ["lib/ref.ex"], { kind: "percent", percent: 40 }],
        ["own", ["lib/a.ex", "lib/b.ex"], ["lib/ref.ex", "x.ex"], { kind: "points", points: 5 }],
        ["none", ["lib/a.ex"], ["lib/ref.ex"], undefined],
      ],
    );
    // A grader's own minimum or none, but not an invalid one.
    for (const invalid of [0, "0%"]) {
      assert.throws(
        () => parseAssignmentManifest({ ...minimal, allGraders: { minScore: invalid } }),
        ManifestError,
        String(invalid),
      );
    }
    // Visibility stays each grader's own.
    assert.throws(
      () => parseAssignmentManifest({ ...minimal, allGraders: { visibility: "public" } }),
      /visibility/,
    );
  });

  void it("parses isolation", () => {
    const manifest = parseAssignmentManifest({ ...minimal, isolation: { student: "vm" } });
    assert.deepEqual(manifest.isolation, { student: "vm", grader: "reset" });
    assert.throws(
      () => parseAssignmentManifest({ ...minimal, isolation: { grader: "full" } }),
      ManifestError,
    );
  });

  void it("is frozen, so that no job changes what the others are graded by", () => {
    const manifest = parseAssignmentManifest({
      ...minimal,
      graders: [{ ...minimal.graders[0], minScore: 2 }],
    });
    // Neither TypeScript nor the runtime lets them change.
    assert.throws(() => {
      // @ts-expect-error The limits are read-only.
      manifest.limits.memoryBytes = 1;
    }, TypeError);
    const minScore = manifest.graders[0]?.minScore;
    assert.ok(minScore?.kind === "points");
    assert.throws(() => {
      // @ts-expect-error A minimum score is read-only.
      minScore.points = 1;
    }, TypeError);
    assert.throws(() => {
      // @ts-expect-error The isolation is read-only.
      manifest.isolation.student = "none";
    }, TypeError);
    assert.throws(() => {
      // @ts-expect-error The graders are read-only.
      manifest.graders.length = 0;
    }, TypeError);
  });

  void it("parses limits", () => {
    const manifest = parseAssignmentManifest({
      ...minimal,
      submission: { ...minimal.submission, maxSize: "80 kB" },
      limits: {
        compileTimeout: "1.5s",
        loadTimeout: "0.5 min",
        testTimeout: "500ms",
        graderTimeout: 5_000,
        jobTimeout: "2 minutes",
        memory: "128 MiB",
        graderMemory: "384 MiB",
        outputSize: "32 KiB",
        payloadSize: "2 MiB",
        graderArtifactSize: "32 MiB",
      },
    });
    assert.equal(manifest.limits.compileTimeoutMs, 1_500);
    assert.equal(manifest.limits.loadTimeoutMs, 30_000);
    assert.equal(manifest.limits.testTimeoutMs, 500);
    assert.equal(manifest.limits.graderTimeoutMs, 5_000);
    assert.equal(manifest.limits.jobTimeoutMs, 120_000);
    assert.equal(manifest.limits.memoryBytes, 128 * 1024 * 1024);
    assert.equal(manifest.limits.graderMemoryBytes, 384 * 1024 * 1024);
    assert.equal(manifest.submission.maxBytes, 80_000);
    assert.equal(manifest.limits.outputBytes, 32 * 1024);
    assert.equal(manifest.limits.payloadBytes, 2 * 1024 * 1024);
    assert.equal(manifest.limits.graderArtifactBytes, 32 * 1024 * 1024);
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

  void it("accepts integer byte counts and rejects the old size keys", () => {
    const manifest = parseAssignmentManifest({
      ...minimal,
      submission: { ...minimal.submission, maxSize: 1_024 },
      limits: { outputSize: 512, payloadSize: 2_048 },
    });
    assert.equal(manifest.submission.maxBytes, 1_024);
    assert.equal(manifest.limits.outputBytes, 512);
    assert.equal(manifest.limits.payloadBytes, 2_048);
    assert.throws(
      () =>
        parseAssignmentManifest({ ...minimal, submission: { ...minimal.submission, maxBytes: 1 } }),
      /maxBytes/,
    );
    assert.throws(
      () => parseAssignmentManifest({ ...minimal, limits: { outputBytes: 1, payloadBytes: 1 } }),
      /outputBytes.*payloadBytes/,
    );
  });
});
