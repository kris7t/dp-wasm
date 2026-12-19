import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";
import * as fc from "fast-check";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { GraderRequest, messagePortChannel, RpcPeer } from "@dp-wasm/core";
import { serveSwiplWorker, type SwiplWorkerAssets } from "@dp-wasm/runtime-swipl";
import * as wire from "../src/worker-protocol.ts";

const MiB = 1024 * 1024;
const encoder = new TextEncoder();
let assets: SwiplWorkerAssets;

before(async () => {
  const loader = new URL(import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));
  const lib = new URL("../prolog/lib/", import.meta.url);
  const files = (await readdir(lib)).filter((file) => file.endsWith(".pl"));
  assets = {
    wasm: await readFile(new URL("../dist/swipl-web.wasm", import.meta.url)),
    data: await readFile(new URL("swipl-web.data", loader)),
    library: await Promise.all(
      files.map(async (fileName) => ({
        fileName,
        source: await readFile(new URL(fileName, lib), "utf8"),
      })),
    ),
  };
});

// Run the worker's real RPC handlers and Wasm in this process.
async function withWorker<T>(
  role: "student" | "grader",
  run: (peer: RpcPeer) => Promise<T>,
  artifactBytes = MiB,
  outputBytes = 4096,
) {
  const { port1, port2 } = new MessageChannel();
  const peer = new RpcPeer(messagePortChannel(port1), {
    maxIncomingRequests: role === "grader" ? 1 : 0,
  });
  try {
    serveSwiplWorker(port2, initialize);
    await peer.request("boot", {
      options: { role, memoryBytes: 64 * MiB, outputBytes, payloadBytes: 65536, artifactBytes },
      assets,
    });
    return await run(peer);
  } finally {
    peer.close();
    port2.close();
  }
}

async function emit(peer: RpcPeer, stream: "user_error" | "user_output", text: string) {
  async function call(request: unknown): Promise<unknown> {
    const reply = await peer.request("call", encoder.encode(JSON.stringify(request)));
    assert.ok(reply instanceof Uint8Array);
    return JSON.parse(new TextDecoder().decode(reply)) as unknown;
  }
  const tokens = [
    ["compound", "emit", 2],
    ["atom", stream],
    ["string", text],
  ];
  const opened = await call(["open", tokens, [], []]);
  assert.ok(Array.isArray(opened) && opened[0] === "opened");
  const id: unknown = opened[1];
  assert.deepEqual(await call(["next", id]), ["answer", id, "last", [["nil"]], null, null]);
}

void describe("SWI-Prolog worker", () => {
  void it("preserves generated plans and shared body/check variables through QLF validation", async () => {
    const rows = fc.array(
      fc.record({
        label: fc.constantFrom("a", "b"),
        n: fc.nat(20),
        max: fc.integer({ min: 1, max: 10 }),
        timeout: fc.integer({ min: 1, max: 1000 }),
        grader: fc.integer({ min: 1, max: 1000 }),
      }),
      { minLength: 2, maxLength: 10 },
    );
    await fc.assert(
      fc.asyncProperty(rows, fc.boolean(), async (cases, rename) => {
        const inputs = cases.map(({ label, n, max, timeout, grader }, i) => [
          label,
          n,
          max,
          max / 2,
          timeout,
          String(grader) + "ms",
          i % 2,
          "row " + String(i),
        ]);
        const source = [
          rename
            ? ":- use_module('./math.pl', [increment/2 as inc])."
            : ":- use_module('./math.pl', [increment/2]).",
          "test(Name, [forall(member([Name,N,Max,Min,T,G,Offset,Text]," +
            JSON.stringify(inputs) +
            ")),",
          "     prepare(Expected is N+1+Offset), max_score(Max), required(Min),",
          "     timeout(T), grader_timeout(G), feedback(Text), true(Actual == Expected)]) :-",
          rename ? "    inc(N, Actual)." : "    increment(N, Actual).",
        ].join("\n");
        const include = [
          {
            fileName: "math.pl",
            source: ":- module(math, [increment/2]).\nincrement(N, X) :- X is N+1.",
          },
        ];
        const build = await withWorker("grader", async (peer) =>
          wire.GraderBuild.parse(
            await peer.request("compileGrader", { fileName: "tests.pl", source, include }),
          ),
        );
        if (!build.ok) assert.fail(build.error);
        assert.deepEqual(
          build.tests,
          cases.map(({ label, max, timeout, grader }) => ({
            name: label,
            maxScore: max,
            required: max / 2,
            timeoutMs: timeout,
            graderTimeoutMs: grader,
          })),
        );
        const validation = await withWorker("grader", (peer) =>
          peer.request("validateGrader", build.artifact),
        );
        assert.deepEqual(validation, { ok: true, tests: build.tests });

        // A third VM has only the QLF. The unique row feedback distinguishes
        // repeated labels even when the score and verdict also coincide.
        await withWorker("grader", async (peer) => {
          const requests: GraderRequest[] = [];
          peer.handle("grader", (value) => {
            const request = GraderRequest.parse(value);
            requests.push(request);
            if (request.type === "beginTest") return { ok: true, testId: String(request.index) };
            assert.equal(request.type, "endTest");
            return { ok: true };
          });
          for (const index of cases.keys()) {
            assert.deepEqual(
              await peer.request("runGrader", { artifact: build.artifact, test: index }),
              { ok: true },
            );
            assert.deepEqual(requests.splice(0), [
              { type: "beginTest", index },
              {
                type: "endTest",
                testId: String(index),
                outcome: { kind: index % 2 === 0 ? "pass" : "fail" },
                failureFeedback: "row " + String(index),
              },
            ]);
            await peer.request("recycle", null);
          }
        });
      }),
      { numRuns: 6 },
    );
  });

  const submission = {
    fileName: "árvíz.pl",
    source:
      ":- module(solution, [emit/2]).\nemit(Stream, Text) :- format(Stream, '~s', [Text]), flush_output(Stream).",
  };

  async function compileSubmission(artifactBytes = MiB) {
    return withWorker(
      "student",
      async (peer) => wire.CompileResult.parse(await peer.request("compile", submission)),
      artifactBytes,
    );
  }

  void it("counts the submission header in the artifact limit and rejects malformed envelopes", async () => {
    const built = await compileSubmission();
    assert.ok(built.ok);
    const { artifact } = built;
    const limit = artifact.byteLength;
    assert.ok((await compileSubmission(limit)).ok);
    const small = await compileSubmission(limit - 1);
    assert.ok(!small.ok);
    assert.match(small.diagnostics.join(), /artifact limit/);

    await withWorker(
      "student",
      async (peer) => {
        const load = (bytes: Uint8Array) => peer.request("load", bytes);
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 0, max: 3 }),
            fc.integer({ min: limit - 4, max: 0xffffffff }),
            fc.integer({ min: 1, max: 64 }),
            async (length, claimed, extra) => {
              await assert.rejects(load(artifact.slice(0, length)), /artifact size/);
              await assert.rejects(load(new Uint8Array(limit + extra)), /artifact size/);
              const invalid = artifact.slice();
              new DataView(invalid.buffer).setUint32(0, claimed, true);
              await assert.rejects(load(invalid), /artifact header/);
            },
          ),
          { numRuns: 20 },
        );
        await assert.rejects(
          load(artifact.slice(0, 4 + new DataView(artifact.buffer).getUint32(0, true))),
          /artifact header/,
        );
        assert.deepEqual(await load(artifact), { ok: true });
        await peer.request("recycle", null);
        assert.deepEqual(await load(artifact.slice()), { ok: true });
        const different = artifact.slice();
        different[limit - 1] = artifact[limit - 1] === 0 ? 1 : 0;
        assert.deepEqual(await load(different), {
          ok: false,
          error: "The VM already loaded a different artifact.",
        });
      },
      limit,
    );
  });

  void it("shares the UTF-8 output limit across streams and restores it on recycle", async () => {
    const built = await compileSubmission();
    assert.ok(built.ok);
    const limit = 4128;
    const chunks = fc.array(fc.constantFrom("x", "ő", "🌻"), { minLength: 1, maxLength: 6 });
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.boolean(),
        chunks,
        fc.nat(3),
        async (split, reverse, parts, remaining) => {
          await withWorker(
            "student",
            async (peer) => {
              const output = { stdout: "", stderr: "" };
              let overflows = 0;
              peer.onEvent("output", (value) => {
                const [stream, text] = wire.OutputChunk.parse(value);
                output[stream] += text;
              });
              peer.onEvent("outputLimit", () => overflows++);

              assert.deepEqual(await peer.request("load", built.artifact), { ok: true });
              // Split a four-byte character at the Wasm buffer's 4096-byte edge.
              const first = "a".repeat(4096 - split) + "🌻";
              const a = reverse ? "user_error" : "user_output";
              const b = reverse ? "user_output" : "user_error";
              await emit(peer, a, first);
              for (const part of parts) await emit(peer, b, part);
              const middle = parts.join("");
              const rest = "x".repeat(limit - encoder.encode(first + middle).byteLength);
              await emit(peer, a, rest);
              assert.deepEqual(output, {
                stdout: reverse ? middle : first + rest,
                stderr: reverse ? first + rest : middle,
              });
              assert.equal(overflows, 0);

              await peer.request("recycle", null);
              output.stdout = output.stderr = "";
              assert.deepEqual(await peer.request("load", built.artifact), { ok: true });
              const prefix = "a".repeat(limit - remaining);
              await emit(peer, "user_output", prefix);
              // Once the emoji doesn't fit, even the smaller suffix must be dropped.
              await emit(peer, "user_error", "🌻x");
              assert.equal(overflows, 1);
              assert.deepEqual(output, { stdout: prefix, stderr: "" });
            },
            MiB,
            limit,
          );
        },
      ),
      {
        numRuns: 12,
        examples: [
          [1, false, ["x"], 0],
          [2, true, ["ő", "🌻"], 1],
          [3, false, ["🌻", "x"], 3],
        ],
      },
    );
  });
});
