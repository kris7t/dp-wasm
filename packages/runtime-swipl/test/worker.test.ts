import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";
import * as fc from "fast-check";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { GraderRequest, messagePortChannel, RpcPeer } from "@dp-wasm/core";
import { serveSwiplWorker, type SwiplWorkerAssets } from "@dp-wasm/runtime-swipl";
import * as wire from "../src/worker-protocol.ts";

const MiB = 1024 * 1024;
const encoder = new TextEncoder();
let assets: Omit<SwiplWorkerAssets, "runtime">;

before(async () => {
  const loader = new URL(import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));
  assets = {
    wasm: await readFile(new URL("../dist/swipl-web.wasm", import.meta.url)),
    data: await readFile(new URL("swipl-web.data", loader)),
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
      assets: {
        ...assets,
        runtime: await readFile(
          new URL(
            role === "grader" ? "../dist/grader.qlf" : "../dist/student_bridge.qlf",
            import.meta.url,
          ),
        ),
      },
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
        const files = { artifact: build.artifact, modules: build.modules };
        assert.equal(files.modules.length, 1);
        const validation = await withWorker("grader", (peer) =>
          peer.request("validateGrader", files),
        );
        assert.deepEqual(validation, { ok: true, tests: build.tests });

        // A third VM has only the QLFs. The unique row feedback distinguishes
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
            assert.deepEqual(await peer.request("runGrader", { ...files, test: index }), {
              ok: true,
            });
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
          const changed = files.modules.map((part) => part.map((byte) => byte ^ 1));
          assert.deepEqual(
            await peer.request("runGrader", { ...files, modules: changed, test: 0 }),
            {
              ok: false,
              error: "The VM already loaded different grader modules.",
            },
          );
        });
      }),
      { numRuns: 6 },
    );
  });

  void it("reproduces grader QLFs across clocks, script names and include positions", async (t) => {
    const helper = {
      fileName: "lib/árvíz.pl",
      source: ":- module(helper, [answer/1]).\nanswer(42).",
    };
    const extra = { fileName: "lib/extra.pl", source: ":- module(extra, [other/0]).\nother." };
    const code = {
      fileName: "tests.pl",
      include: [helper, extra],
      compileOnly: [
        { fileName: "oracle.pl", source: ":- module(oracle, [expected/1]).\nexpected(42)." },
      ],
      source: [
        ":- use_module('./lib/árvíz.pl').",
        "check(X) :- answer(X).",
        "test(first, [prepare(oracle:expected(X))]) :- check(X).",
      ].join("\n"),
    };
    let now = Date.UTC(2001, 0, 1);
    t.mock.method(Date, "now", () => now);
    const compile = (input: typeof code) =>
      withWorker("grader", async (peer) => {
        const result = wire.GraderBuild.parse(await peer.request("compileGrader", input));
        if (!result.ok) assert.fail(result.error);
        return result;
      });
    const first = await compile(code);
    now = Date.UTC(2035, 6, 1);
    assert.deepEqual(await compile(code), first);
    const other = await compile({
      ...code,
      fileName: "other.pl",
      source: code.source.replace("first", "second"),
      include: code.include.toReversed(),
    });
    assert.notDeepEqual(other.artifact, first.artifact);
    assert.deepEqual(other.modules, first.modules.toReversed());
  });

  void it("keeps ordinary callers stable but preserves compile-time decisions", async () => {
    const compile = (flag: boolean) =>
      withWorker("grader", async (peer) => {
        const build = wire.GraderBuild.parse(
          await peer.request("compileGrader", {
            fileName: "tests.pl",
            source: "test(example) :- true.",
            include: [
              {
                fileName: "settings.pl",
                source:
                  ":- module(settings, [enabled/0]).\nenabled :- " + (flag ? "true." : "fail."),
              },
              {
                fileName: "caller.pl",
                source:
                  ":- module(caller, [check/0]).\n:- use_module('./settings.pl').\ncheck :- enabled.",
              },
              {
                fileName: "conditional.pl",
                source: [
                  ":- module(conditional, [check/0]).",
                  ":- if(settings:enabled).",
                  "check :- true.",
                  ":- else.",
                  "check :- fail.",
                  ":- endif.",
                ].join("\n"),
              },
            ],
          }),
        );
        if (!build.ok) assert.fail(build.error);
        return build;
      });
    const on = await compile(true);
    const off = await compile(false);
    assert.deepEqual(on.artifact, off.artifact);
    assert.equal(on.modules.length, 3);
    assert.notDeepEqual(on.modules[0], off.modules[0]);
    assert.deepEqual(on.modules[1], off.modules[1]);
    assert.notDeepEqual(on.modules[2], off.modules[2]);
  });

  void it("charges the script and every include against one grader artifact limit", async () => {
    const code = {
      fileName: "tests.pl",
      source: "test(example) :- true.",
      include: [
        { fileName: "empty.pl", source: "" },
        { fileName: "nested/lib.pl", source: ":- module(lib, [answer/1]).\nanswer(42)." },
      ],
    };
    const compile = (limit?: number) =>
      withWorker(
        "grader",
        async (peer) => wire.GraderBuild.parse(await peer.request("compileGrader", code)),
        limit,
      );
    const build = await compile();
    if (!build.ok) assert.fail(build.error);
    const { artifact, modules } = build;
    assert.equal(modules.length, 2);
    const size = [artifact, ...modules].reduce((n, file) => n + file.byteLength, 0);
    assert.deepEqual(await compile(size), build);
    const small = await compile(size - 1);
    assert.ok(!small.ok);
    assert.match(small.error, /artifact limit/);
    await withWorker(
      "grader",
      async (peer) => {
        await assert.rejects(
          peer.request("validateGrader", { artifact, modules }),
          /artifact size/,
        );
        await assert.rejects(
          peer.request("runGrader", { artifact, modules, test: 0 }),
          /artifact size/,
        );
      },
      size - 1,
    );
    const validate = (parts: Uint8Array[]) =>
      withWorker(
        "grader",
        async (peer) =>
          wire.GraderValidation.parse(
            await peer.request("validateGrader", { artifact, modules: parts }),
          ),
        size,
      );
    assert.deepEqual(await validate(modules), { ok: true, tests: build.tests });
    for (const invalid of [modules.slice(1), modules.toReversed()]) {
      const result = await validate(invalid);
      assert.ok(!result.ok);
      assert.match(result.error, /grader_includes/);
    }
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

  async function diagnose(source: string) {
    // Any output would fail: it has no handler.
    const { ok, diagnostics } = await withWorker("student", async (peer) => {
      return wire.CompileResult.parse(
        await peer.request("compile", { fileName: "solution.pl", source }),
      );
    });
    const lines = source.split("\n");
    return {
      ok,
      // With what each marks.
      diagnostics: diagnostics.map(({ severity, message, from, to }) => [
        severity,
        message,
        from?.line,
        from && to && lines[from.line - 1]?.slice(from.column, to.column),
      ]),
    };
  }

  void it("reports every error and warning, and where", async () => {
    const source = [
      "p('😀', Unused).",
      "q(1).",
      "r(1).",
      "q(2).",
      "atom_length(a, b).",
      "s(X Y).",
      ":- use_module(library(nosuch)).",
      ":- fail.",
    ];
    const { ok, diagnostics } = await diagnose(source.join("\n"));
    assert.equal(ok, false);
    assert.deepEqual(
      diagnostics.map(([severity, message, ...where]) => [
        severity,
        String(message).split("\n")[0],
        ...where,
      ]),
      [
        [
          "error",
          "'$record_clause'/4: No permission to modify static procedure atom_length/2",
          5,
          undefined,
        ],
        ["error", "Syntax error: Operator expected", 6, undefined],
        ["error", "source_sink `library(nosuch)' does not exist", 7, undefined],
        ["warning", "Singleton variable: Unused", 1, "Unused"],
        ["warning", "Clauses of q/1 are not together in the source-file", 4, undefined],
        ["warning", "Goal (directive) failed: use_module(library(nosuch))", 7, undefined],
        ["warning", "Goal (directive) failed: fail", 8, undefined],
      ],
    );
  });

  void it("reports files that don't exist", async () => {
    for (const load of ["include", "consult", "ensure_loaded", "use_module"]) {
      const { ok, diagnostics } = await diagnose(`p.\n:- ${load}(nosuch).\nq r.\n`);
      assert.equal(ok, false);
      // And goes on.
      assert.deepEqual(diagnostics[1]?.slice(1, 3), ["Syntax error: Operator expected", 3]);
      assert.deepEqual(diagnostics[0], [
        "error",
        "source_sink `nosuch' does not exist",
        2,
        undefined,
      ]);
    }
  });

  void it("reports a submission that halts, and what came before", async () => {
    const halted = (status: number, line: number) => [
      "error",
      `The submission called halt(${String(status)}) while it was compiling.`,
      line,
      undefined,
    ];
    for (const [source, ...expected] of [
      ["p.\n:- halt.\nq r.\n", halted(0, 2)],
      ["p.\n:- catch(halt(3), _, true).\n", halted(3, 2)],
      ["\n:- initialization(main).\nmain :- halt.\n", halted(0, 2)],
      [
        "a b.\np(X).\n:- halt.\n",
        ["error", "Syntax error: Operator expected", 1, undefined],
        halted(0, 3),
        ["warning", "Singleton variable: X", 2, "X"],
      ],
    ] as const) {
      assert.deepEqual(await diagnose(source), { ok: false, diagnostics: expected });
    }
    // Not called while compiling.
    assert.deepEqual(await diagnose(":- initialization(main, main).\nmain :- halt.\n"), {
      ok: true,
      diagnostics: [],
    });
  });

  void it("accepts a submission with warnings, and keeps errors after many", async () => {
    const warned = await diagnose("p(Unused).\n");
    assert.ok(warned.ok);
    assert.deepEqual(warned.diagnostics, [["warning", "Singleton variable: Unused", 1, "Unused"]]);

    const clauses = Array.from({ length: 60 }, (_, i) => `p${String(i)}(X).`);
    const many = await diagnose([...clauses, "a b."].join("\n"));
    assert.ok(!many.ok);
    assert.equal(many.diagnostics.length, 50);
    assert.deepEqual(many.diagnostics[0]?.slice(0, 3), [
      "error",
      "Syntax error: Operator expected",
      61,
    ]);
  });

  void it("counts the submission header in the artifact limit and rejects malformed envelopes", async () => {
    const built = await compileSubmission();
    assert.ok(built.ok);
    const { artifact } = built;
    const limit = artifact.byteLength;
    assert.ok((await compileSubmission(limit)).ok);
    const small = await compileSubmission(limit - 1);
    assert.ok(!small.ok);
    assert.match(small.diagnostics[0]?.message ?? "", /artifact limit/);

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
