/** Exercise the real VM adapter with controlled replies from dp_runner. */
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import * as fc from "fast-check";

import { type GraderHost, MAX_DIAGNOSTICS, MAX_TEXT, type Outcome } from "@dp-wasm/core";
import { recordingBundle } from "./recording-bundle.ts";

const unused = () => assert.fail("unexpected grader request");
const host: GraderHost = { beginTest: unused, call: unused, rejectReply: unused, endTest: unused };
const code = { source: "g", fileName: "g.exs", include: [] };
const empty = new Uint8Array();
const timeout = 60_000;

function protocolError(result: Outcome<unknown>, detail: string) {
  assert.ok(!result.ok);
  assert.deepEqual(result.failure, { kind: "protocol_error", detail });
}

async function runners(t: TestContext) {
  const { boot } = await recordingBundle(t);
  const student = await boot({ artifactBytes: 8, payloadBytes: 8 });
  const grader = await boot({ role: "grader", artifactBytes: 8 });
  t.after(async () => {
    student.vm.dispose();
    grader.vm.dispose();
    await Promise.all([student.vm.exited, grader.vm.exited]);
  });
  return { ...student, grader };
}

void describe("dp_runner replies", () => {
  void it("rejects malformed or contradictory replies for each operation", async (t) => {
    const { vm, popcorn, grader } = await runners(t);
    let data: unknown = { ok: true };
    popcorn.tryCall = grader.popcorn.tryCall = () => Promise.resolve({ ok: true, data });
    assert.ok((await vm.load(empty, timeout, timeout)).ok);

    // Each field here is required and none accepts null. Also try sending
    // both branches of a reply together, e.g. success with an error.
    function* corrupt(valid: Record<string, unknown>, extra: string) {
      for (const key of Object.keys(valid)) {
        const missing = Object.fromEntries(
          Object.entries(valid).filter(([field]) => field !== key),
        );
        yield missing;
        yield { ...valid, [key]: null };
      }
      yield { ...valid, [extra]: "unexpected" };
    }
    for (data of [
      ...corrupt({ ok: true, diagnostics: [], artifact: "" }, "error"),
      ...corrupt({ ok: false, diagnostics: [] }, "artifact"),
      ...[...corrupt({ severity: "error", message: "m" }, "extra")].map((diagnostic) => ({
        ok: false,
        diagnostics: [diagnostic],
      })),
    ]) {
      protocolError(await vm.compile("s", "s.ex", timeout), "unexpected compile reply");
    }
    for (data of [
      ...corrupt({ ok: true }, "error"),
      ...corrupt({ ok: false, error: "failed" }, "artifact"),
    ]) {
      protocolError(await vm.load(empty, timeout, timeout), "unexpected load reply");
      protocolError(await grader.vm.runGrader(empty, 0, host, timeout), "unexpected grade reply");
    }
    for (data of corrupt({ payload: "AQ==" }, "error")) {
      protocolError(await vm.call(empty), "unexpected call reply");
    }
    const tests = [...corrupt({ name: "t", max_score: 1 }, "extra")];
    for (data of [
      ...corrupt({ ok: true, artifact: "", modules: [], tests: [] }, "error"),
      ...tests.map((test) => ({ ok: true, artifact: "", modules: [], tests: [test] })),
    ]) {
      protocolError(await grader.vm.compileGrader(code, timeout), "unexpected compileGrader reply");
    }
    for (data of corrupt({ ok: true }, "reusable")) {
      protocolError(await vm.recycle(true, timeout), "unexpected reset reply");
    }
  });

  void it("checks artifacts and payloads against their separate decoded byte limits", async (t) => {
    const { boot } = await recordingBundle(t);
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ maxLength: 512, size: "max" }),
        fc.constantFrom(-1, 0, 1),
        fc.constantFrom(-1, 0, 1),
        async (bytes, artifactOffset, payloadOffset) => {
          const artifactBytes = Math.max(1, bytes.length + artifactOffset);
          const payloadBytes = Math.max(1, bytes.length + payloadOffset);
          const { vm, popcorn } = await boot({ artifactBytes, payloadBytes });
          const grader = await boot({ role: "grader", artifactBytes, payloadBytes });
          const artifact = Buffer.from(bytes).toString("base64");
          const diagnostics = [{ severity: "warning", message: "warning" }];
          popcorn.tryCall = grader.popcorn.tryCall = (server, request) => {
            assert.equal(server, "dp_runner");
            assert.ok(Array.isArray(request));
            switch (request[0]) {
              case "compile":
                return Promise.resolve({ ok: true, data: { ok: true, artifact, diagnostics } });
              case "compileGrader":
                return Promise.resolve({
                  ok: true,
                  data: { ok: true, artifact, modules: [], tests: [] },
                });
              case "load":
                return Promise.resolve({ ok: true, data: { ok: true } });
              case "call":
                return Promise.resolve({ ok: true, data: { payload: artifact } });
              default:
                return assert.fail("unexpected operation");
            }
          };
          try {
            const compiled = await vm.compile("s", "s.ex", timeout);
            const built = await grader.vm.compileGrader(code, timeout);
            assert.ok(compiled.ok && built.ok);
            if (bytes.length <= artifactBytes) {
              assert.deepEqual(compiled.value, {
                ok: true,
                artifact: bytes,
                diagnostics,
              });
              assert.deepEqual(built.value, { ok: true, artifact: bytes, tests: [] });
            } else {
              assert.ok(!compiled.value.ok && !built.value.ok);
              assert.match(compiled.value.diagnostics[0]?.message ?? "", /exceeds/);
              assert.match(built.value.error, /exceeds/);
            }
            assert.ok((await vm.load(empty, timeout, timeout)).ok);
            const reply = await vm.call(empty);
            if (bytes.length <= payloadBytes) {
              assert.ok(reply.ok);
              assert.deepEqual(reply.value, bytes);
            } else protocolError(reply, `the reply exceeds ${String(payloadBytes)} bytes`);
          } finally {
            vm.dispose();
            grader.vm.dispose();
            await Promise.all([vm.exited, grader.vm.exited]);
          }
        },
      ),
    );
  });

  void it("limits a grader's artifact and modules together, and loads both", async (t) => {
    const { boot } = await recordingBundle(t);
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    const bytes = (text: string) => new Uint8Array(Buffer.from(text));
    for (const [artifactBytes, fits] of [
      [6, true],
      [5, false],
    ] as const) {
      const grader = await boot({ role: "grader", artifactBytes });
      const sent: unknown[] = [];
      grader.popcorn.tryCall = (_server, request) => {
        sent.push(request);
        const reply = {
          ok: true,
          artifact: base64("abc"),
          modules: [base64("de"), base64("f")],
          tests: [],
        };
        return Promise.resolve({
          ok: true,
          data: (request as unknown[])[0] === "grade" ? { ok: true } : reply,
        });
      };
      try {
        const built = await grader.vm.compileGrader(code, timeout);
        assert.ok(built.ok);
        if (!fits) {
          assert.ok(!built.value.ok);
          assert.match(built.value.error, /exceeds 5 bytes/);
          continue;
        }
        assert.deepEqual(built.value, {
          ok: true,
          artifact: bytes("abc"),
          modules: [bytes("de"), bytes("f")],
          tests: [],
        });
        const { artifact, modules } = built.value as {
          artifact: Uint8Array;
          modules: Uint8Array[];
        };
        assert.ok((await grader.vm.runGrader(artifact, 0, host, timeout, modules)).ok);
        assert.deepEqual(sent.at(-1), ["grade", base64("abc"), [base64("de"), base64("f")], 0, 1]);
      } finally {
        grader.vm.dispose();
        await grader.vm.exited;
      }
    }
  });

  void it("rejects invalid base64 even when the forgiving decoder would recover bytes", async (t) => {
    const { vm, popcorn, grader } = await runners(t);
    popcorn.tryCall = () => Promise.resolve({ ok: true, data: { ok: true } });
    assert.ok((await vm.load(empty, timeout, timeout)).ok);
    for (const artifact of ["!!!!", "AQ", "A Q==", "AR==", "AQJ="]) {
      popcorn.tryCall = () =>
        Promise.resolve({ ok: true, data: { ok: true, artifact, diagnostics: [] } });
      protocolError(await vm.compile("s", "s.ex", timeout), "invalid base64");
      grader.popcorn.tryCall = () =>
        Promise.resolve({ ok: true, data: { ok: true, artifact, modules: [], tests: [] } });
      protocolError(await grader.vm.compileGrader(code, timeout), "invalid base64");
      grader.popcorn.tryCall = () =>
        Promise.resolve({
          ok: true,
          data: { ok: true, artifact: "", modules: [artifact], tests: [] },
        });
      protocolError(await grader.vm.compileGrader(code, timeout), "invalid base64");
      popcorn.tryCall = () => Promise.resolve({ ok: true, data: { payload: artifact } });
      protocolError(await vm.call(empty), "invalid base64");
    }
  });

  void it("bounds diagnostics and preserves the meaning of negative replies", async (t) => {
    const { vm, popcorn, grader } = await runners(t);
    const error = "x".repeat(MAX_TEXT + 1);
    const diagnostics = Array<unknown>(MAX_DIAGNOSTICS + 1).fill({
      severity: "error",
      message: error,
      from: { line: 1, column: 0 },
    });
    popcorn.tryCall = () => Promise.resolve({ ok: true, data: { ok: false, diagnostics } });
    const compile = await vm.compile("s", "s.ex", timeout);
    assert.ok(compile.ok && !compile.value.ok);
    assert.equal(compile.value.diagnostics.length, MAX_DIAGNOSTICS);
    assert.ok(compile.value.diagnostics.every(({ message }) => message.length === MAX_TEXT));

    popcorn.tryCall = grader.popcorn.tryCall = () =>
      Promise.resolve({ ok: true, data: { ok: false, error } });
    const load = await vm.load(empty, timeout, timeout);
    assert.ok(!load.ok && load.failure.kind === "crashed");
    assert.equal(load.failure.detail?.length, MAX_TEXT);
    const built = await grader.vm.compileGrader(code, timeout);
    const run = await grader.vm.runGrader(empty, 0, host, timeout);
    for (const result of [built, run]) {
      assert.ok(result.ok && !result.value.ok);
      assert.equal(result.value.error.length, MAX_TEXT);
    }
    popcorn.tryCall = () => Promise.resolve({ ok: true, data: { ok: false } });
    assert.deepEqual(await vm.recycle(true, timeout), { ok: true, value: { reusable: false } });
    popcorn.tryCall = () => Promise.resolve({ ok: false, error: { message: error } });
    const failed = await vm.recycle(true, timeout);
    assert.ok(!failed.ok && failed.failure.kind === "crashed");
    assert.equal(failed.failure.detail?.length, MAX_TEXT);
  });
});
