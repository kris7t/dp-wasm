/**
 * End-to-end: grades the example assignment's submissions with real Popcorn
 * VMs in sandboxed host processes. Needs the cooked bundle
 * (`npm run build:bundle`).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { compileGraders, maxMessageBytes, runJob } from "@dp-wasm/core";
import { type Assignment, jobSpec, loadAssignment, ProcessPool } from "@dp-wasm/node";
import { DEFAULT_LIMITS, type JobResult, type TestResult } from "@dp-wasm/model";

const root = join(import.meta.dirname, "../../../..");
const example = join(root, "examples/elixir/fib");
const bundle = join(root, "packages/runtime-popcorn/bundle/index.mjs");

void describe(
  "grading examples/elixir/fib",
  { skip: !existsSync(bundle) && "run npm run build:bundle first" },
  () => {
    let pool: ProcessPool;
    let assignment: Assignment;
    const results = new Map<string, JobResult>();

    before(async () => {
      pool = new ProcessPool({ jobs: 3 });
      assignment = await loadAssignment(example);
      // Compiled once for these jobs; graders defined in the tests below are
      // compiled by their jobs instead.
      const graders = await compileGraders(
        pool,
        assignment.manifest.runtime,
        assignment.graders,
        assignment.manifest.limits,
      );
      const names = ["good", "slow", "broken", "evil", "forge"];
      await Promise.all(
        names.map(async (name) => {
          const source = await readFile(join(example, "submissions", `${name}.exs`), "utf8");
          const spec = { ...jobSpec(assignment, name, source), graders };
          if (name === "evil") {
            // Give the VM's memory and output limits time to trigger on busy runners.
            spec.limits = { ...spec.limits, testTimeoutMs: 5_000 };
          }
          results.set(name, await runJob(pool, spec));
        }),
      );
    });

    after(() => pool.close());

    const test = (submission: string, name: string): TestResult => {
      const found = results.get(submission)?.tests.find((t) => t.name === name);
      assert.ok(found, `${submission}: no test "${name}"`);
      return found;
    };

    void it("gives a correct submission full marks", () => {
      const result = results.get("good");
      assert.equal(result?.status, "graded");
      assert.equal(result.score, result.maxScore);
      assert.equal(result.maxScore, 14);
      assert.equal(test("good", "greet returns :ok").stdout, "Hello, Ada!\n");
    });

    void it("reports compile errors without running graders", () => {
      const result = results.get("broken");
      assert.equal(result?.status, "compile_error");
      assert.ok(result.compile.diagnostics.some(({ from }) => from?.line === 3));
      assert.deepEqual(result.tests, []);
    });

    void it("times out slow code per test", () => {
      assert.equal(test("slow", "fib(10)").status, "passed");
      assert.equal(test("slow", "fib(90)").status, "timeout");
    });

    void it("contains malicious submissions", () => {
      // A pid stays in the student VM as a handle; an unknown atom arrives as UnknownAtom.
      assert.equal(test("evil", "fib(10)").status, "failed");
      assert.match(
        test("evil", "fib(1)").feedback ?? "",
        /UnknownAtom<:an_atom_the_grader_has_never_seen>/,
      );
      // System.halt and memory exhaustion end the VM, not the host process.
      assert.equal(test("evil", "fib(-1) raises ArgumentError").status, "crashed");
      assert.match(
        test("evil", "fib(20)").detail ?? "",
        /Cannot allocate \d+ bytes of memory \(of type "heap"\)/,
      );
      // Asking the host to run JavaScript ends the VM.
      const runJs = test("evil", "square_all");
      assert.equal(runJs.status, "crashed");
      assert.match(runJs.detail ?? "", /the VM sent otp:run_js, which the sandbox refuses/);
      const flood = test("evil", "greet returns :ok");
      assert.equal(flood.status, "crashed");
      assert.equal(flood.detail, "Output limit exceeded.");
      assert.equal(Buffer.byteLength(flood.stdout ?? ""), assignment.manifest.limits.outputBytes);
    });

    void it("enforces deadlines even when the student-side stub is replaced", () => {
      const result = results.get("forge");
      assert.equal(result?.score, 0);
      // The first call replaces the stub; the next one gets the forged one.
      const forged = test("forge", "counter keeps state across calls");
      assert.equal(forged.status, "timeout");
      assert.equal(
        forged.detail,
        `Student VM time limit exceeded (${String(assignment.manifest.limits.testTimeoutMs)} ms).`,
      );
    });

    void it("refuses submissions that define modules the sandbox has", async () => {
      for (const [mod, source] of [
        ["Enum", "defmodule Enum do\n  def fib(n), do: n\nend\n"],
        ["Grader.Mine", "defmodule Grader.Mine do\nend\n"],
      ]) {
        const result = await runJob(pool, jobSpec(assignment, mod ?? "", source ?? ""));
        assert.equal(result.status, "compile_error");
        assert.deepEqual(result.compile.diagnostics, [
          {
            severity: "error",
            message: `the submission defines ${mod ?? ""}, which is reserved: use a module name of its own`,
            from: { line: 1, column: 10 },
          },
        ]);
      }
    });

    void it("says what failed in a submission's compile-time code, and where", async () => {
      for (const [name, source, line, message] of [
        [
          "raises",
          'defmodule Helper do\n  def boom(x), do: raise(ArgumentError, "boom #{x}")\nend\n' +
            "defmodule Solution do\n  Helper.boom(1)\nend\n",
          2,
          "** (ArgumentError) boom 1\n    solution.exs:2: Helper.boom/1\n    solution.exs:5: (module)",
        ],
        [
          "throws",
          "Enum.each([1], fn x -> throw({:bad, x}) end)\n",
          1,
          "** (throw) {:bad, 1}\n    solution.exs:1: anonymous fn in (file)\n    solution.exs:1: (file)",
        ],
      ] as const) {
        const result = await runJob(pool, jobSpec(assignment, name, source));
        assert.equal(result.status, "compile_error");
        assert.deepEqual(result.compile.diagnostics, [
          { severity: "error", message, from: { line, column: 0 } },
        ]);
      }
    });

    void it("records separate streams for compilation and for each test", async () => {
      const spec = jobSpec(
        assignment,
        "streams",
        `
        IO.write("compile out")
        IO.write(:stderr, "compile err")

        defmodule Solution do
          def print do
            IO.write("test out")
            Task.await(Task.async(fn -> IO.write(:stderr, "test err") end))
          end

          def overflow do
            IO.write(String.duplicate("x", 30))
            IO.write(:stderr, "éé")
          end
        end
        `,
      );
      const result = await runJob(pool, {
        ...spec,
        limits: { ...spec.limits, outputBytes: 32 },
        graders: [
          {
            kind: "source" as const,
            name: "streams",
            fileName: "streams.exs",
            include: [],
            source: `
            require Grader

            Grader.test "printing" do
              {:ok, :ok} = Grader.student_call(Solution.print())
              {:ok, :ok} = Grader.student_call(Solution.print())
            end

            Grader.test "overflow" do
              {:error, :output_limit} = Grader.student_call(Solution.overflow())
            end

            Grader.test "quiet" do
              :ok
            end
            `,
          },
        ],
      });
      assert.equal(result.status, "graded");
      assert.equal(result.compile.stdout, "compile out");
      assert.equal(result.compile.stderr, "compile err");
      const [printing, overflow, quiet] = result.tests;
      assert.equal(printing?.status, "passed");
      assert.equal(printing.stdout, "test outtest out");
      assert.equal(printing.stderr, "test errtest err");
      assert.equal(overflow?.status, "crashed");
      assert.equal(overflow.detail, "Output limit exceeded.");
      assert.equal(overflow.stdout, "x".repeat(30));
      assert.equal(overflow.stderr, "é");
      assert.equal(quiet?.stdout, undefined);
      assert.equal(quiet?.stderr, undefined);
    });

    void it("fails calls to functions the submission does not define", async () => {
      const spec = jobSpec(assignment, "missing", "defmodule Solution do\nend\n");
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "missing",
            fileName: "missing.exs",
            include: [],
            source: `
            require Grader

            Grader.test "fib" do
              {:error, {:raise, "UndefinedFunctionError", message}} =
                Grader.student_call(Solution.fib(1))

              Grader.Assertions.fail(message)
            end
            `,
          },
        ],
      });
      assert.equal(result.status, "graded");
      const [fib] = result.tests;
      assert.equal(fib?.status, "failed");
      assert.match(fib.feedback ?? "", /Solution\.fib\/1 is undefined or private/);
    });

    void it("bounds diagnostics, artifacts and replies in the host process", async () => {
      const unused = Array.from({ length: 120 }, (_, i) => `def f${String(i)}(x), do: 1`);
      const spec = jobSpec(
        assignment,
        "large",
        `
        defmodule Solution do
          ${unused.join("\n")}
          def big, do: String.duplicate("a", 100_000)
        end
        `,
      );
      const grader = {
        kind: "source" as const,
        name: "large",
        fileName: "large.exs",
        include: [],
        source: `
        import ExUnit.Assertions
        require Grader

        Grader.test "big" do
          assert {:error, :protocol_error} = Grader.student_call(Solution.big())
        end
        `,
      };
      const limited = (payloadBytes: number) =>
        runJob(pool, { ...spec, limits: { ...spec.limits, payloadBytes }, graders: [grader] });

      const result = await limited(64_000);
      assert.equal(result.status, "graded");
      assert.equal(result.compile.diagnostics.length, 50);
      assert.match(result.compile.diagnostics[0]?.message ?? "", /variable "x" is unused/);
      const [big] = result.tests;
      // The submission's answer, so not one for review.
      assert.equal(big?.status, "crashed");
      assert.equal(big.detail, "The VM sent an invalid reply: the reply exceeds 64000 bytes.");

      const tiny = await limited(1_000);
      assert.equal(tiny.status, "compile_error");
      assert.deepEqual(tiny.compile.diagnostics, [
        { severity: "error", message: "The compiled submission exceeds 1000 bytes." },
      ]);
    });

    void it("bounds compiled graders by their own limit, not the payload size", async () => {
      // An expected answer embedded in the compiled grader, larger than a payload.
      const grader = {
        kind: "source" as const,
        name: "embedded",
        fileName: "embedded.exs",
        include: [],
        source: `
        require Grader

        # Pseudorandom, so that compressing the literal doesn't shrink it.
        {expected, _} =
          Enum.map_reduce(1..100_000, 1, fn _, x ->
            x = rem(x * 1_103_515_245 + 12_345, 2_147_483_648)
            {<<div(x, 65_536)>>, x}
          end)

        expected = IO.iodata_to_binary(expected)

        Grader.test "embedded" do
          if byte_size(expected) != 100_000, do: Grader.Assertions.fail()
        end
        `,
      };
      const limits = { ...assignment.manifest.limits, payloadBytes: 64_000 };
      const [compiled] = await compileGraders(pool, assignment.manifest.runtime, [grader], limits);
      assert.ok(compiled);
      const spec = jobSpec(
        assignment,
        "embedded",
        await readFile(join(example, "submissions", "good.exs"), "utf8"),
      );
      const result = await runJob(pool, { ...spec, limits, graders: [compiled] });
      assert.equal(result.status, "graded");
      assert.equal(result.tests[0]?.status, "passed");

      await assert.rejects(
        compileGraders(pool, assignment.manifest.runtime, [grader], {
          ...limits,
          graderArtifactBytes: 64_000,
        }),
        { message: "grader embedded does not compile: the compiled grader exceeds 64000 bytes" },
      );
    });

    void it("kills a host process that sends an oversized message, affecting only its job", async () => {
      const log: string[] = [];
      const sizes = { ...maxMessageBytes(DEFAULT_LIMITS), student: 100_000 };
      const small = new ProcessPool({
        jobs: 2,
        maxMessageBytes: sizes,
        log: (message) => log.push(message),
      });
      // Raising it afterwards changes nothing: the pool keeps its own copy.
      sizes.student = 1_000_000_000;
      try {
        const good = jobSpec(
          assignment,
          "good",
          await readFile(join(example, "submissions", "good.exs"), "utf8"),
        );
        const big = jobSpec(
          assignment,
          "big",
          'defmodule Solution do\n  def fib(_), do: String.duplicate("a", 150_000)\nend\n',
        );
        big.limits = { ...big.limits, payloadBytes: 300_000 };
        // At the same time: neither shares a host process with the other.
        const [goodResult, bigResult] = await Promise.all([
          runJob(small, good),
          runJob(small, big),
        ]);
        assert.equal(goodResult.status, "graded");
        assert.equal(goodResult.score, goodResult.maxScore);
        // Not a test failure: the job is graded again, and fails the same way.
        assert.equal(bigResult.status, "infrastructure_error");
        const killed =
          /^the sandbox host process \(killed: message of \d+ bytes exceeds the limit of 100000 bytes\)$/;
        assert.match(bigResult.retried ?? "", killed);
        assert.match(
          bigResult.error ?? "",
          /^Lost a host process twice, the second time the sandbox host process \(killed: /,
        );
      } finally {
        await small.close();
      }
      assert.match(
        log.join("\n"),
        /killed a student host process: message of \d+ bytes exceeds the limit of 100000 bytes/,
      );
    });

    void it("counts a host process that can't hand out a VM in time as lost", async () => {
      const log: string[] = [];
      // No host process starts, let alone boots a VM, within 1 ms.
      const slow = new ProcessPool({ leaseTimeoutMs: 1, log: (message) => log.push(message) });
      try {
        const source = await readFile(join(example, "submissions", "good.exs"), "utf8");
        const result = await runJob(slow, jobSpec(assignment, "good", source));
        assert.equal(result.status, "infrastructure_error");
        assert.equal(
          result.retried,
          "the sandbox host process (no VM became available within 1 ms)",
        );
      } finally {
        await slow.close();
      }
      assert.match(log.join("\n"), /killed a student host process: no VM within 1 ms/);
    });

    void it("runs a grader's top level once, when it is compiled", async () => {
      const reference = {
        fileName: "lib/reference.ex",
        source: "defmodule Ref do\n  def double(n), do: 2 * n\nend\n",
      };
      const grader = {
        kind: "source" as const,
        name: "planned",
        fileName: "planned.exs",
        include: [],
        compileOnly: [reference],
        source: `
        use Grader

        IO.puts("planning")

        for n <- [1, 2, 3] do
          expected = Ref.double(n)

          test "double(#{n})" do
            assert {:ok, ^expected} = student_call(Solution.double(n))
          end
        end
        `,
      };
      const [compiled] = await compileGraders(
        pool,
        assignment.manifest.runtime,
        [grader],
        assignment.manifest.limits,
      );
      assert.ok(compiled);
      const spec = jobSpec(
        assignment,
        "double",
        "defmodule Solution do\n  def double(n), do: n + n\nend\n",
      );
      const result = await runJob(pool, { ...spec, graders: [compiled] });
      assert.equal(result.status, "graded");
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status]),
        [
          ["double(1)", "passed"],
          ["double(2)", "passed"],
          ["double(3)", "passed"],
        ],
      );
      assert.doesNotMatch(result.log ?? "", /planning/);
    });

    void it("defines tests in a macro, with its hygienic variables", async () => {
      // The macro's `n` and `expected` are hygienic, and the script has an
      // `n` of its own: each test body captures the right one.
      const macros = {
        fileName: "lib/double_tests.ex",
        source: `
        defmodule DoubleTests do
          use Grader

          defmacro test_all(name, inputs) do
            quote do
              for n <- unquote(inputs) do
                expected = 2 * n

                test "#{unquote(name)}(#{n})" do
                  assert {:ok, actual} = student_call(Solution.double(n))
                  assert actual == expected
                end
              end
            end
          end
        end
        `,
      };
      const grader = {
        kind: "source" as const,
        name: "macro",
        fileName: "macro.exs",
        include: [macros],
        compileOnly: [],
        source: `
        use Grader
        require DoubleTests

        n = 5
        DoubleTests.test_all("double", [1, 2])

        test "outer n" do
          assert {:ok, 10} = student_call(Solution.double(n))
        end
        `,
      };
      const [compiled] = await compileGraders(
        pool,
        assignment.manifest.runtime,
        [grader],
        assignment.manifest.limits,
      );
      assert.ok(compiled);
      const spec = jobSpec(
        assignment,
        "macro",
        "defmodule Solution do\n  def double(n), do: n + n\nend\n",
      );
      const result = await runJob(pool, { ...spec, graders: [compiled] });
      assert.equal(result.status, "graded");
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status]),
        [
          ["double(1)", "passed"],
          ["double(2)", "passed"],
          ["outer n", "passed"],
        ],
      );
    });

    void it("finishes a test with feedback when a student_call! or student_fetch! fails, including in children", async () => {
      const grader = {
        kind: "source" as const,
        name: "bang",
        fileName: "bang.exs",
        include: [],
        compileOnly: [],
        source: `
        use Grader

        test "returns the value" do
          h = student_call!(Solution.pair(), return: {:value, :handle})
          assert {1, handle} = h
          assert student_fetch!(handle) == 2
        end

        test "raises" do
          assert :ok = student_call!(Solution.fail("bad input"))
        end

        test "throws" do
          assert :ok = student_call!(Solution.toss())
        end

        test "monitored child call" do
          {pid, ref} = spawn_monitor(fn -> student_call!(Solution.toss()) end)
          receive do
            {:DOWN, ^ref, :process, ^pid, _} -> :ok
          end
        end

        test "linked child call", feedback: "Child call failed." do
          Task.async(fn -> student_call!(Solution, :fail, ["bad input"]) end)
          |> Task.await(:infinity)
        end

        test "monitored child fetch" do
          handle = student_call!(Solution.pair(), return: :handle)
          {pid, ref} = spawn_monitor(fn -> student_fetch!(handle, [:value]) end)
          receive do
            {:DOWN, ^ref, :process, ^pid, _} -> :ok
          end
        end

        test "silent fetch", feedback: nil do
          handle = student_call!(Solution.pair(), return: :handle)
          student_fetch!(handle, [:value])
        end

        test "invalid shape", feedback: "Fallback" do
          handle = student_call!(Solution.pair(), return: :handle)
          student_fetch!(handle, :bad_shape)
        end

        test "child timeout", timeout: "200ms", feedback: "Too slow." do
          Task.async(fn -> student_call!(Solution.hang()) end)
          |> Task.await(:infinity)
        end
        `,
      };
      const [compiled] = await compileGraders(
        pool,
        assignment.manifest.runtime,
        [grader],
        assignment.manifest.limits,
      );
      assert.ok(compiled);
      const spec = jobSpec(
        assignment,
        "bang",
        `defmodule Solution do
          def pair, do: {1, 2}
          def fail(arg), do: raise(ArgumentError, "no " <> arg)
          def toss, do: throw(:up)
          def hang, do: hang()
        end
        `,
      );
      const result = await runJob(pool, { ...spec, graders: [compiled] });
      assert.equal(result.status, "graded");
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status, t.feedback]),
        [
          ["returns the value", "passed", undefined],
          ["raises", "failed", 'Solution.fail("bad input") raised ArgumentError: no bad input'],
          ["throws", "failed", "Solution.toss() threw :up"],
          ["monitored child call", "failed", "Solution.toss() threw :up"],
          ["linked child call", "failed", "Child call failed."],
          [
            "monitored child fetch",
            "failed",
            "fetching #Grader.Handle<1> returned {1, 2}, which doesn't have the shape the test expects",
          ],
          ["silent fetch", "failed", undefined],
          ["invalid shape", "grader_error", undefined],
          ["child timeout", "timeout", "Too slow."],
        ],
      );
      assert.match(result.tests[7]?.detail ?? "", /invalid shape: :bad_shape/);
    });

    void it("defines tests in a compile-only function, as if it were a macro", async () => {
      // The body compiles into the script with the function's imports
      // and module attribute; the module itself stays compile-only.
      const tests = {
        fileName: "lib/double_tests.ex",
        source: `
        defmodule DoubleTests do
          use Grader
          @factor 2

          def test_all(name, inputs) do
            alias Ref, as: R

            for n <- inputs do
              expected = R.double(n)

              test "#{name}(#{n})" do
                assert {:ok, actual} = student_call(Solution.double(n))
                assert actual == @factor * n and actual == expected
              end
            end
          end
        end
        `,
      };
      const reference = {
        fileName: "lib/reference.ex",
        source: "defmodule Ref do\n  def double(n), do: 2 * n\nend\n",
      };
      const grader = {
        kind: "source" as const,
        name: "function",
        fileName: "function.exs",
        include: [],
        compileOnly: [reference, tests],
        source: `
        DoubleTests.test_all("double", [1, 2])
        DoubleTests.test_all("again", [3])
        `,
      };
      const [compiled] = await compileGraders(
        pool,
        assignment.manifest.runtime,
        [grader],
        assignment.manifest.limits,
      );
      assert.ok(compiled);
      const spec = jobSpec(
        assignment,
        "function",
        "defmodule Solution do\n  def double(n), do: n + n\nend\n",
      );
      const result = await runJob(pool, { ...spec, graders: [compiled] });
      assert.equal(result.status, "graded");
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status]),
        [
          ["double(1)", "passed"],
          ["double(2)", "passed"],
          ["again(3)", "passed"],
        ],
      );
    });

    void it("refuses local calls in a test body defined in a function", async () => {
      // The body is compiled in the grader script's module, where a local
      // call would call another function, or one of the same name.
      const tests = {
        fileName: "lib/local_tests.ex",
        source: `
        defmodule LocalTests do
          require Grader

          def test_all do
            Grader.test "local" do
              expected(:value, &expected/1)
            end
          end

          def expected(_value, _f \\\\ nil), do: :ok
        end
        `,
      };
      for (const script of [
        "LocalTests.test_all()",
        "def expected(_value, _f), do: :ok\n        LocalTests.test_all()",
      ]) {
        const grader = {
          kind: "source" as const,
          name: "local",
          fileName: "local.exs",
          include: [],
          compileOnly: [tests],
          source: script,
        };
        await assert.rejects(
          compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits),
          {
            message:
              /Grader\.test in LocalTests \(lib\/local_tests\.ex:6\) calls expected\/2 at line 7, expected\/1 at line 7 as a local function, but the test is compiled into the grader script, not LocalTests: call LocalTests\.expected\/2 remotely/,
          },
          script,
        );
      }
    });

    void it("registers tests from functions only while the grader compiles", async () => {
      const late = {
        fileName: "lib/late.ex",
        source: `
        defmodule Late do
          require Grader

          def register do
            Grader.test "late" do
              :ok
            end
          end
        end
        `,
      };
      const grader = {
        kind: "source" as const,
        name: "late",
        fileName: "late.exs",
        include: [late],
        compileOnly: [],
        source: `
        require Grader

        Grader.test "registers another test" do
          Late.register()
        end
        `,
      };
      const [compiled] = await compileGraders(
        pool,
        assignment.manifest.runtime,
        [grader],
        assignment.manifest.limits,
      );
      assert.ok(compiled);
      const spec = jobSpec(assignment, "late", "defmodule Solution do\nend\n");
      const result = await runJob(pool, { ...spec, graders: [compiled] });
      const [only] = result.tests;
      assert.equal(result.tests.length, 1);
      assert.equal(only?.status, "grader_error");
      assert.match(only.detail ?? "", /Grader\.test in Late defines a test only when called/);
    });

    void it("keeps compile-only modules out of compiled graders", async () => {
      const grader = {
        kind: "source" as const,
        name: "leaky",
        fileName: "leaky.exs",
        include: [],
        compileOnly: [
          { fileName: "lib/reference.ex", source: "defmodule Ref do\n  def answer, do: 42\nend\n" },
        ],
        source: `
        require Grader

        Grader.test "answer" do
          Grader.student_call(Solution.answer()) == {:ok, Ref.answer()}
        end
        `,
      };
      await assert.rejects(
        compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits),
        { message: /The grader script calls Ref\.answer\/0 at run time, but Ref is compile-only/ },
      );
    });

    void it("rejects unresolved static runtime calls in the compiled grader", async () => {
      const grader = {
        kind: "source" as const,
        name: "unresolved",
        fileName: "unresolved.exs",
        include: [
          { fileName: "helpers.ex", source: "defmodule Helpers do\n  def present, do: :ok\nend" },
        ],
        compileOnly: [],
      };
      for (const [call, expected] of [
        [
          "MissingGraderModule.check()",
          /unresolved\.exs:3:.*MissingGraderModule\.check\/0 is undefined/,
        ],
        ["Helpers.missing()", /unresolved\.exs:3:.*Helpers\.missing\/0 is undefined/],
        ["Enum.missing([])", /unresolved\.exs:3:.*Enum\.missing\/1 is undefined/],
      ] as const) {
        const source = `use Grader\ntest "unresolved" do\n  ${call}\nend`;
        await assert.rejects(
          compileGraders(
            pool,
            assignment.manifest.runtime,
            [{ ...grader, source }],
            assignment.manifest.limits,
          ),
          { message: expected },
        );
      }
    });

    void it("says what failed in a grader's compile-time code, and where", async () => {
      const failing = (name: string, source: string) => ({
        kind: "source" as const,
        name,
        fileName: `${name}.exs`,
        include: [
          {
            fileName: "lib/helpers.ex",
            source: "defmodule Helpers do\n  def twice(n) when n > 0, do: 2 * n\nend\n",
          },
        ],
        compileOnly: [
          {
            fileName: "lib/reference.ex",
            source:
              'defmodule Ref do\n  def answer(n) when n < 0, do: raise(ArgumentError, "negative")\nend\n',
          },
        ],
        source,
      });
      const compile = (grader: ReturnType<typeof failing>) =>
        compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits);
      // Raised by a compile-only module the script's top level calls.
      await assert.rejects(
        compile(failing("raises", "require Grader\n\nexpected = Ref.answer(-1)\n")),
        {
          message:
            "grader raises does not compile: ** (ArgumentError) negative\n" +
            "    lib/reference.ex:2: Ref.answer/1\n" +
            "    raises.exs:3: (module)",
        },
      );
      // Raised by an included module the script's top level calls: located by
      // the module's file where the VM reports no line, as for a clause that didn't match.
      await assert.rejects(
        compile(failing("calls", "require Grader\n\ntwice = Helpers.twice(0)\n")),
        {
          message:
            /^grader calls does not compile: \*\* \(FunctionClauseError\) no function clause matching in Helpers\.twice\/1[^]*\n {4}lib\/helpers\.ex(?::2)?: Helpers\.twice\/1\n {4}calls\.exs:3: \(module\)$/,
        },
      );
      // Thrown from a function the top level defines: not a timeout for want of a reply.
      await assert.rejects(
        compile(failing("throws", "Enum.each([1], fn x -> throw({:bad, x}) end)\n")),
        {
          message:
            "grader throws does not compile: ** (throw) {:bad, 1}\n" +
            "    throws.exs:1: anonymous fn in (module)\n" +
            "    throws.exs:1: (module)",
        },
      );
    });

    void it("transfers only structs the grader loads when tests run", async () => {
      const grader = {
        kind: "source" as const,
        name: "structs",
        fileName: "structs.exs",
        include: [],
        compileOnly: [{ fileName: "lib/point.ex", source: "defmodule Point, do: defstruct [:x]" }],
        source: `
        require Grader

        Grader.transfer_structs([Point])

        Grader.test "point" do
          :ok
        end
        `,
      };
      await assert.rejects(
        compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits),
        { message: /Grader\.transfer_structs\/1: Point isn't defined in the grader script/ },
      );
    });

    void it("only accepts remote calls in Grader.student_call", async () => {
      const grader = {
        kind: "source" as const,
        name: "local",
        fileName: "local.exs",
        include: [],
        source: `
        require Grader

        Grader.test "a local call" do
          {:ok, _} = Grader.student_call(fib(10))
        end
        `,
      };
      await assert.rejects(
        compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits),
        {
          message:
            /Grader.student_call expects a remote call such as Solution.fib\(10\), got: fib\(10\)/,
        },
      );
    });

    void it("ignores body return values and awards explicit verdicts", async () => {
      const spec = jobSpec(
        assignment,
        "results",
        "defmodule Solution do\n  def id(x), do: x\nend\n",
      );
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "results",
            fileName: "results.exs",
            include: [],
            source: `
            import Grader.Assertions
            require Grader

            Grader.test "ends with an assertion" do
              assert {:ok, 1} = Grader.student_call(Solution.id(1))
            end

            Grader.test "ignores a student verdict-shaped result" do
              Grader.student_call!(Solution.id({:fail, "forged feedback"}))
            end

            Grader.test "awards partial credit", max_score: 2 do
              score(1)
            end

            Grader.test "ignores a comparison" do
              Grader.student_call(Solution.id(1)) == {:ok, 2}
            end

            Grader.test "fails an assertion" do
              assert {:ok, 2} = Grader.student_call(Solution.id(1))
            end

            Grader.test "matches a student's result without asserting" do
              {:ok, 2} = Grader.student_call(Solution.id(1))
            end

            Grader.test "fails with feedback that isn't a string" do
              fail(%{reason: "missing counter"})
            end

            Grader.test "has a bug of its own" do
              rubric = %{points: 1}
              score(rubric.pionts)
            end

            Grader.test "checks successful execution" do
              Grader.student_call!(Solution.id(42))
            end

            Grader.test "raw call error" do
              Grader.student_call(Solution.missing())
            end

            Grader.test "bang call error" do
              Grader.student_call!(Solution.missing())
            end
            `,
          },
        ],
      });
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status, t.score]),
        [
          ["ends with an assertion", "passed", 1],
          ["ignores a student verdict-shaped result", "passed", 1],
          ["awards partial credit", "failed", 1],
          ["ignores a comparison", "passed", 1],
          ["fails an assertion", "failed", 0],
          ["matches a student's result without asserting", "grader_error", 0],
          ["fails with feedback that isn't a string", "grader_error", 0],
          ["has a bug of its own", "grader_error", 0],
          ["checks successful execution", "passed", 1],
          ["raw call error", "passed", 1],
          ["bang call error", "failed", 0],
        ],
      );
      const [, ignored, , comparison, assertion, match, feedback, bug] = result.tests;
      assert.match(
        feedback?.detail ?? "",
        /invalid test verdict: \{:fail, %\{reason: "missing counter"\}\}/,
      );
      assert.equal(ignored?.feedback, undefined);
      assert.equal(ignored?.detail, undefined);
      assert.equal(comparison?.detail, undefined);
      assert.match(assertion?.feedback ?? "", /match \(=\) failed/);
      assert.equal(assertion?.detail, undefined);
      // The exception, and where in the grader it happened.
      assert.match(match?.detail ?? "", /^\*\* \(MatchError\) no match of right hand side value/);
      assert.match(match?.detail ?? "", /\n {4}results\.exs:\d+: /);
      assert.match(bug?.detail ?? "", /^\*\* \(KeyError\) key :pionts not found/);
      assert.match(bug?.detail ?? "", /\n {4}results\.exs:\d+: /);
    });

    void it("accepts grading assertions with bindings, verdicts and feedback", async () => {
      const spec = jobSpec(
        assignment,
        "grading-assertions",
        "defmodule Solution do\n  def id(x), do: x\n  def hang, do: hang()\nend\n",
      );
      const result = await runJob(pool, {
        ...spec,
        isolation: { ...spec.isolation, grader: "none" },
        graders: [
          {
            kind: "source" as const,
            name: "grading-assertions",
            fileName: "assertions.exs",
            include: [],
            source: `
            use Grader
            require ExUnit.Assertions

            test "binds with feedback" do
              assert {:ok, value} = student_call(Solution.id(42)), "Wrong shape"
              assert value == 42
            end

            test "message mismatch", feedback: "Fallback" do
              assert {:ok, 2} = student_call(Solution.id(1)), "Wrong answer."
              raise "unreachable"
            end

            test "partial credit", max_score: 2, feedback: "Fallback" do
              assert {:ok, 2} = student_call(Solution.id(1)), score(1, "First part correct.")
              raise "unreachable"
            end

            test "partial credit diagnostic", max_score: 2 do
              assert {:ok, 2} = student_call(Solution.id(1)), score(1)
            end

            test "silent", feedback: "Fallback" do
              refute match?({:ok, _}, student_call(Solution.id(42))), fail(nil)
            end

            test "receive binds" do
              send(self(), {:answer, 42})
              assert_received {:answer, value}, "No answer"
              assert value == 42
            end

            test "receive failure", max_score: 2 do
              assert_receive :answer, 0, score(1, "No message.")
            end

            test "assert_raise action", max_score: 2 do
              assert_raise ArgumentError, fn -> :ok end, score(1, "No exception.")
            end

            test "linked child verdict", max_score: 2, feedback: "Task failed." do
              Task.async(fn -> assert false, score(1) end)
              |> Task.await(:infinity)
              raise "unreachable"
            end

            test "unlinked child verdict" do
              spawn(fn -> assert false, "Child failed." end)
              receive do
                :unreachable -> :ok
              end
            end

            test "nested assertion" do
              assert ExUnit.Assertions.assert(false), {:score, 1, "Wrong feedback"}
            end

            test "grader error", feedback: "Fallback" do
              assert raise("grader bug"), {:score, 1}
            end

            test "early verdict", max_score: 2 do
              finish_test({:score, 1, "Done."})
              raise "unreachable"
            end

            test "full score feedback", max_score: 2, feedback: "Fallback" do
              assert false, {:score, 2, "Full credit."}
            end

            test "student timeout", timeout: "200ms", max_score: 2, feedback: "Fallback" do
              assert {:ok, _} = student_call(Solution.hang()), {:score, 1, "Too slow."}
            end

            test "next test", feedback: "Fallback" do
              assert {:ok, 42} = student_call(Solution.id(42))
            end

            test "silent partial credit", max_score: 2, feedback: "Fallback" do
              assert false, score(1, nil)
            end

            test "assertion fallback", feedback: "Default feedback." do
              assert false
            end

            test "no default diagnostic", feedback: nil do
              assert false
            end

            test "score fallback", max_score: 2, feedback: "Partial credit." do
              score(1)
            end

            test "rounded full score", max_score: 2, feedback: "Fallback" do
              score(1.9999999)
            end

            test "pass helper", feedback: "Fallback" do
              pass()
              raise "unreachable"
            end

            test "failure helper", feedback: "Failed." do
              fail()
              raise "unreachable"
            end

            test "timeout fallback", timeout: "200ms", feedback: "Timed out." do
              student_call(Solution.hang())
            end

            test "delta diagnostic", max_score: 2 do
              assert_in_delta 1, 2, 0.1, score(1)
            end

            test "exception message diagnostic", max_score: 2 do
              assert_raise ArgumentError, "expected", fn -> raise ArgumentError, "other" end, score(1)
            end

            test "successful actions are skipped" do
              assert_in_delta 1, 1, 0.1, fail("Unexpected failure.")
              refute_in_delta 1, 2, 0.1, fail("Unexpected failure.")
              assert_raise ArgumentError, fn -> raise ArgumentError end, fail("Unexpected failure.")
              assert_raise ArgumentError, "expected", fn -> raise ArgumentError, "expected" end, fail("Unexpected failure.")
            end

            test "diagnostic scope is restored", max_score: 2 do
              try do
                assert false, score(1)
              catch
                :throw, _ -> :ok
              end
              score(1)
            end

            test "failure action diagnostic" do
              assert false, fail()
            end

            test "huge positive score", max_score: 2, feedback: "Fallback" do
              score(Integer.pow(10, 400), "Full credit.")
            end

            test "huge negative score", max_score: 2, feedback: "Fallback" do
              score(-Integer.pow(10, 400))
            end

            test "largest test maximum", max_score: 1000000 do
              score(Integer.pow(10, 400))
            end

            test "large finite float", max_score: 2 do
              score(1.0e300)
            end
            `,
          },
        ],
      });

      assert.deepEqual(
        result.tests.map(({ name, status, score }) => [name, status, score]),
        [
          ["binds with feedback", "passed", 1],
          ["message mismatch", "failed", 0],
          ["partial credit", "failed", 1],
          ["partial credit diagnostic", "failed", 1],
          ["silent", "failed", 0],
          ["receive binds", "passed", 1],
          ["receive failure", "failed", 1],
          ["assert_raise action", "failed", 1],
          ["linked child verdict", "failed", 1],
          ["unlinked child verdict", "failed", 0],
          ["nested assertion", "failed", 0],
          ["grader error", "grader_error", 0],
          ["early verdict", "failed", 1],
          ["full score feedback", "passed", 2],
          ["student timeout", "timeout", 0],
          ["next test", "passed", 1],
          ["silent partial credit", "failed", 1],
          ["assertion fallback", "failed", 0],
          ["no default diagnostic", "failed", 0],
          ["score fallback", "failed", 1],
          ["rounded full score", "passed", 2],
          ["pass helper", "passed", 1],
          ["failure helper", "failed", 0],
          ["timeout fallback", "timeout", 0],
          ["delta diagnostic", "failed", 1],
          ["exception message diagnostic", "failed", 1],
          ["successful actions are skipped", "passed", 1],
          ["diagnostic scope is restored", "failed", 1],
          ["failure action diagnostic", "failed", 0],
          ["huge positive score", "passed", 2],
          ["huge negative score", "failed", 0],
          ["largest test maximum", "passed", 1000000],
          ["large finite float", "passed", 2],
        ],
        JSON.stringify(result.tests),
      );
      const feedback = result.tests.map((test) => test.feedback);
      assert.equal(feedback[1], "Wrong answer.");
      assert.equal(feedback[2], "First part correct.");
      assert.match(feedback[3] ?? "", /match \(=\) failed/);
      assert.equal(feedback[4], undefined);
      assert.equal(feedback[6], "No message.");
      assert.equal(feedback[7], "No exception.");
      assert.equal(feedback[8], "Task failed.");
      assert.equal(feedback[9], "Child failed.");
      assert.match(feedback[10] ?? "", /Expected truthy, got false/);
      assert.match(result.tests[11]?.detail ?? "", /grader bug/);
      assert.equal(feedback[11], undefined);
      assert.equal(feedback[12], "Done.");
      assert.equal(feedback[13], "Full credit.");
      assert.equal(feedback[14], "Too slow.");
      assert.equal(feedback[15], undefined);
      assert.equal(feedback[16], undefined);
      assert.equal(feedback[17], "Default feedback.");
      assert.equal(feedback[18], undefined);
      assert.equal(feedback[19], "Partial credit.");
      assert.equal(feedback[20], undefined);
      assert.equal(feedback[21], undefined);
      assert.equal(feedback[22], "Failed.");
      assert.equal(feedback[23], "Timed out.");
      assert.match(feedback[24] ?? "", /difference/);
      assert.match(feedback[25] ?? "", /expected/);
      assert.equal(feedback[26], undefined);
      assert.equal(feedback[27], undefined);
      assert.match(feedback[28] ?? "", /Expected truthy, got false/);
      assert.equal(feedback[29], "Full credit.");
      assert.equal(feedback[30], "Fallback");
      assert.equal(feedback[31], undefined);
      assert.equal(feedback[32], undefined);
    });

    void it("shares the current test with child processes and expires it between runs", async () => {
      const source = `
      defmodule Solution do
        def id(value), do: value
      end
      `;
      const spec = jobSpec(assignment, "children", source);
      const result = await runJob(pool, {
        ...spec,
        isolation: { ...spec.isolation, grader: "none" },
        graders: [
          {
            kind: "source" as const,
            name: "children",
            fileName: "children.exs",
            include: [],
            source: `
            defmodule Helpers do
              require Grader

              def keep(value), do: Grader.student_call!(Solution.id(value), return: :handle)
              def read(handle), do: Grader.student_fetch!(handle)
            end

            import ExUnit.Assertions
            require Grader

            Grader.test "retain a child, handle and stream" do
              parent = self()
              child = spawn(fn ->
                {:ok, supervisor} = Task.Supervisor.start_link()
                send(parent, {:ready, supervisor})
                receive do
                  {:check, sender} ->
                    result = try do
                      Helpers.keep(:old)
                    rescue
                      error in ArgumentError -> Exception.message(error)
                    end
                    send(sender, {:old_child, result})
                end
                Process.sleep(:infinity)
              end)
              assert_receive {:ready, supervisor}, 1000
              stream = Grader.student_call!(Solution.id([1, 2]), return: {:stream, :value})
              :persistent_term.put(:previous_test, {supervisor, child, Helpers.keep(:old), stream})
            end

            Grader.test "new scope for spawned and supervised processes" do
              {supervisor, child, old_handle, old_stream} = :persistent_term.get(:previous_test)
              assert_raise ArgumentError, ~r/belongs to another test/, fn -> Helpers.read(old_handle) end
              assert_raise ArgumentError, ~r/belongs to another test/, fn -> Enum.to_list(old_stream) end

              parent = self()
              send(child, {:check, parent})
              assert_receive {:old_child, "student calls require a process belonging to an open Grader.test"}

              spawn(fn -> send(parent, {:spawned, Helpers.keep(:spawned)}) end)
              assert_receive {:spawned, handle}, 1000
              assert :spawned = Task.async(fn -> Helpers.read(handle) end) |> Task.await()
              task = Task.Supervisor.async_nolink(supervisor, fn -> Helpers.keep(:supervised) end)
              assert :supervised = task |> Task.await() |> Helpers.read()
            end
            `,
          },
        ],
      });
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status, t.feedback ?? t.detail]),
        [
          ["retain a child, handle and stream", "passed", undefined],
          ["new scope for spawned and supervised processes", "passed", undefined],
        ],
      );
    });

    void it("resets the grader VM between a grader's tests", async () => {
      const spec = jobSpec(assignment, "reset", "defmodule Solution do\n  def id(x), do: x\nend\n");
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "reset",
            fileName: "reset.exs",
            include: [],
            source: `
            import ExUnit.Assertions
            require Grader

            Grader.test "leaves state behind" do
              parent = self()
              spawn(fn ->
                Process.register(self(), :leftover)
                IO.puts("output of a process the test started")
                send(parent, :registered)
                Process.sleep(:infinity)
              end)
              receive do
                :registered -> :ok
              end
              :ets.new(:leftover_table, [:named_table, :public])
              Code.compile_string("defmodule Leftover do\n  def x, do: 1\nend\n")
              Application.put_env(:elixir, :leftover, true)
              {:ok, _} = Application.ensure_all_started(:ex_unit)
              # Not reset, so it shows that the next test runs in this VM.
              :persistent_term.put(:leftover_vm, true)
              IO.puts("output of the test")
            end

            Grader.test "finds none of it" do
              assert :persistent_term.get(:leftover_vm, false)
              assert Process.whereis(:leftover) == nil
              assert :ets.whereis(:leftover_table) == :undefined
              refute Code.ensure_loaded?(Leftover)
              assert Application.get_env(:elixir, :leftover) == nil
              refute List.keymember?(Application.started_applications(), :ex_unit, 0)
              assert Process.whereis(ExUnit.Server) == nil
            end
            `,
          },
        ],
      });
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status, t.feedback ?? t.detail]),
        [
          ["leaves state behind", "passed", undefined],
          ["finds none of it", "passed", undefined],
        ],
      );
      assert.match(result.log ?? "", /output of a process the test started/);
      assert.match(result.log ?? "", /output of the test/);
    });

    void it("keeps a grader timeout as such when its test gave up a host of its own", async () => {
      const source = await readFile(join(example, "submissions", "good.exs"), "utf8");
      const spec = jobSpec(assignment, "good", source);
      // Expires while each test's student VM boots in a process of its own.
      spec.limits = { ...spec.limits, graderTimeoutMs: 150 };
      const result = await runJob(pool, {
        ...spec,
        isolation: { student: "process", grader: "reset" },
      });
      assert.equal(result.retried, undefined);
      assert.equal(result.status, "graded");
      assert.ok(result.tests.some((t) => t.status === "grader_timeout"));
    });

    void it("runs a job's tests in student VMs as its isolation allows", async () => {
      const source = `
      defmodule Solution.App do
        use Application
        def start(_, _), do: Agent.start_link(fn -> nil end, name: :leftover_app)
      end

      defmodule Solution do
        def leave do
          Process.register(spawn(fn -> Process.sleep(:infinity) end), :leftover)
          # An application's processes aren't the test's, but its application master's.
          spec = [description: ~c"leftover", vsn: ~c"1", modules: [], registered: [],
                  applications: [:kernel, :stdlib], mod: {Solution.App, []}]
          :ok = :application.load({:application, :leftover, spec})
          {:ok, _} = Application.ensure_all_started(:leftover)
          # Not reset, so it shows whether the next test runs in this VM.
          :persistent_term.put(:leftover_vm, true)
          # The test's session, and a process linked to it.
          :persistent_term.put(:leftover_session, self())
          {:ok, _} = Agent.start_link(fn -> nil end, name: :leftover_linked)
          IO.puts("first")
          :ok
        end

        def found do
          IO.puts("second")
          session = :persistent_term.get(:leftover_session, nil)
          {:persistent_term.get(:leftover_vm, false), Process.whereis(:leftover) != nil,
           Process.whereis(:leftover_app) != nil, session != nil and Process.alive?(session),
           Process.whereis(:leftover_linked) != nil}
        end
      end
      `;
      const grader = (expected: string) => ({
        kind: "source" as const,
        name: "isolation",
        fileName: "isolation.exs",
        include: [],
        source: `
        import ExUnit.Assertions
        require Grader

        Grader.test "leaves state behind" do
          assert :ok = Grader.student_call!(Solution.leave())
        end

        Grader.test "looks for it" do
          assert ${expected} = Grader.student_call!(Solution.found())
        end
        `,
      });
      const modes = [
        ["process", "{false, false, false, false, false}"],
        ["vm", "{false, false, false, false, false}"],
        ["reset", "{true, false, false, false, false}"],
        // The last test's session is over, but what it linked to lives on.
        ["none", "{true, true, true, false, true}"],
      ] as const;
      for (const [student, expected] of modes) {
        const result = await runJob(pool, {
          ...jobSpec(assignment, student, source),
          graders: [grader(expected)],
          isolation: { student, grader: student === "process" ? "process" : "reset" },
        });
        assert.deepEqual(
          result.tests.map((t) => [t.status, t.feedback ?? t.detail, t.stdout]),
          [
            ["passed", undefined, "first\n"],
            ["passed", undefined, "second\n"],
          ],
          student,
        );
      }
    });

    void it("discards a student VM whose application doesn't stop", async () => {
      const source = `
      defmodule Solution.App do
        use Application
        def start(_, _), do: Agent.start_link(fn -> nil end, name: :stuck_app)
        def stop(_), do: Process.sleep(:infinity)
      end

      defmodule Solution do
        def start do
          spec = [description: ~c"stuck", vsn: ~c"1", modules: [], registered: [],
                  applications: [:kernel, :stdlib], mod: {Solution.App, []}]
          :ok = :application.load({:application, :stuck, spec})
          {:ok, _} = Application.ensure_all_started(:stuck)
          :ok
        end

        def running, do: Process.whereis(:stuck_app) != nil
      end
      `;
      const result = await runJob(pool, {
        ...jobSpec(assignment, "stuck", source),
        graders: [
          {
            kind: "source" as const,
            name: "stuck",
            fileName: "stuck.exs",
            include: [],
            source: `
            import ExUnit.Assertions
            require Grader

            Grader.test "starts an application" do
              assert :ok = Grader.student_call!(Solution.start())
            end

            Grader.test "runs in a fresh VM" do
              refute Grader.student_call!(Solution.running())
            end
            `,
          },
        ],
        isolation: { student: "reset", grader: "reset" },
      });
      assert.deepEqual(
        result.tests.map((t) => [t.status, t.feedback ?? t.detail]),
        [
          ["passed", undefined],
          ["passed", undefined],
        ],
      );
    });

    void it("frees the heaps of a test's processes for the next test in the VM", async () => {
      // Each test needs a third of the VM's memory, in heaps that grow, are
      // shrunk and are freed: what BEAM's own allocators would leak.
      const source = `
      defmodule Solution do
        def build(n), do: Task.await(Task.async(fn -> length(build(n, [])) end), :infinity)
        defp build(0, acc), do: acc
        defp build(n, acc), do: build(n - 1, [n | acc])
      end
      `;
      const tests = Array.from(
        { length: 6 },
        (_, i) => `
        Grader.test "round ${String(i + 1)}" do
          assert 3_000_000 = Grader.student_call!(Solution.build(3_000_000))
        end
        `,
      );
      const spec = jobSpec(assignment, "heaps", source);
      const result = await runJob(pool, {
        ...spec,
        limits: { ...spec.limits, testTimeoutMs: 20_000 },
        graders: [
          {
            kind: "source" as const,
            name: "heaps",
            fileName: "heaps.exs",
            include: [],
            source: `import ExUnit.Assertions\nrequire Grader\n${tests.join("")}`,
          },
        ],
        isolation: { student: "reset", grader: "reset" },
      });
      assert.equal(spec.limits.memoryBytes, 256 * 1024 * 1024);
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status, t.feedback ?? t.detail]),
        tests.map((_, i) => [`round ${String(i + 1)}`, "passed", undefined]),
      );
    });

    void it("reports zero-point and required tests by the grader's verdict", async () => {
      const spec = jobSpec(assignment, "gates", "defmodule Solution do\n  def id(x), do: x\nend\n");
      const source = `
        import ExUnit.Assertions
        require Grader

        Grader.test "zero-point gate", max_score: 0, required: true do
          assert {:ok, 2} = Grader.student_call(Solution.id(1))
        end

        Grader.test "zero-point pass", max_score: 0 do
          assert {:ok, 1} = Grader.student_call(Solution.id(1))
        end

        Grader.test "partial is enough", max_score: 4, required: 2 do
          Grader.Assertions.score(3, "most of it")
        end
        `;
      const grader = {
        kind: "source" as const,
        name: "gates",
        fileName: "gates.exs",
        include: [],
        source,
      };
      const result = await runJob(pool, { ...spec, graders: [grader] });
      assert.equal(result.status, "graded", result.error ?? "");
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status, t.score, t.required]),
        [
          ["zero-point gate", "failed", 0, true],
          ["zero-point pass", "passed", 0, undefined],
          ["partial is enough", "failed", 3, 2],
        ],
      );
      assert.deepEqual(result.verdict, {
        kind: "failed",
        reasons: ['gates: required test "zero-point gate" failed'],
      });
      // The plan carries the requirements, also when compiled ahead.
      const [compiled] = await compileGraders(
        pool,
        assignment.manifest.runtime,
        [grader],
        assignment.manifest.limits,
      );
      assert.deepEqual(
        compiled?.plan.tests.map((t) => t.required),
        [true, undefined, 2],
      );
    });

    void it("rejects a required score above a test's max_score, or finer than a micropoint", async () => {
      for (const required of ["2", "1.0e-10"]) {
        const grader = {
          kind: "source" as const,
          name: "required",
          fileName: "required.exs",
          include: [],
          source: `
          require Grader

          Grader.test "too much", max_score: 1, required: ${required} do
            :ok
          end
          `,
        };
        await assert.rejects(
          compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits),
          {
            message: new RegExp(
              `the required option of test "too much" must be true, or a score above 0 and at most its max_score \\(1\\), with at most 6 decimal places, got: ${required.replace(".", "\\.")}`,
            ),
          },
          required,
        );
      }
    });

    void it("rejects invalid test scores and feedback options", async () => {
      for (const maxScore of ["-1", "0.1234567"]) {
        const grader = {
          kind: "source" as const,
          name: "weights",
          fileName: "weights.exs",
          include: [],
          source: `
          require Grader

          Grader.test "typo", max_score: ${maxScore} do
            :ok
          end
          `,
        };
        await assert.rejects(
          compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits),
          {
            message: new RegExp(
              `the max_score of test "typo" must be a number from 0 to 1000000, with at most 6 decimal places, got: ${maxScore.replace(".", "\\.")}`,
            ),
          },
          maxScore,
        );
      }

      const grader = {
        kind: "source" as const,
        name: "feedback",
        fileName: "feedback.exs",
        include: [],
        source: `
          require Grader
          Grader.test "bad feedback", feedback: 42 do
            :ok
          end
        `,
      };
      await assert.rejects(
        compileGraders(pool, assignment.manifest.runtime, [grader], assignment.manifest.limits),
        { message: /the feedback option of test "bad feedback" must be a string or nil/ },
      );
    });

    void it("expands a helper macro at the end of a test once", async () => {
      const spec = jobSpec(assignment, "once", "defmodule Solution do\nend\n");
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "once",
            fileName: "once.exs",
            include: [
              {
                fileName: "helpers.ex",
                source: `
                defmodule Counted do
                  # Scores how many times it was expanded, counting this one.
                  defmacro expansions do
                    count = Process.get(:expansions, 0) + 1
                    Process.put(:expansions, count)
                    quote do: Grader.Assertions.score(unquote(count))
                  end
                end
                `,
              },
            ],
            source: `
            require Grader
            require Counted

            Grader.test "counted", max_score: 5 do
              Counted.expansions()
            end
            `,
          },
        ],
      });
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.score]),
        [["counted", 1]],
      );
    });

    void it("runs assertions through aliases, imports and helper macros", async () => {
      const spec = jobSpec(
        assignment,
        "assertions",
        "defmodule Solution do\n  def id(x), do: x\nend\n",
      );
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "assertions",
            fileName: "assertions.exs",
            include: [
              {
                fileName: "helpers.ex",
                source: `
                defmodule Imports do
                  # Imports what it uses in its expansion, not where it is defined.
                  defmacro assert_true(x) do
                    quote do
                      import ExUnit.Assertions
                      assert unquote(x)
                    end
                  end
                end

                defmodule Helpers do
                  import ExUnit.Assertions

                  defmacro assert_id(x) do
                    quote do
                      assert unquote(x) == Grader.student_call!(Solution.id(unquote(x)))
                    end
                  end
                end
                `,
              },
            ],
            source: `
            require Grader
            require ExUnit.Assertions, as: A
            require Helpers
            require Imports

            Grader.test "aliased" do
              A.assert 1 == Grader.student_call!(Solution.id(1))
            end

            Grader.test "piped" do
              Grader.student_call!(Solution.id(1)) |> A.assert()
            end

            Grader.test "in a helper" do
              Helpers.assert_id(1)
            end

            Grader.test "in a helper that imports" do
              Imports.assert_true(1 == Grader.student_call!(Solution.id(1)))
            end

            Grader.test "imported in the body" do
              import ExUnit.Assertions
              assert 1 == Grader.student_call!(Solution.id(1))
            end

            Grader.test "aliased in the body" do
              require ExUnit.Assertions, as: B
              B.assert 1 == Grader.student_call!(Solution.id(1))
            end
            `,
          },
        ],
      });
      // Each body completes after its assertion.
      assert.deepEqual(
        result.tests.map((t) => [t.name, t.status, t.score]),
        [
          ["aliased", "passed", 1],
          ["piped", "passed", 1],
          ["in a helper", "passed", 1],
          ["in a helper that imports", "passed", 1],
          ["imported in the body", "passed", 1],
          ["aliased in the body", "passed", 1],
        ],
      );
    });

    void it("refuses to pass funs to the student VM", async () => {
      const spec = jobSpec(assignment, "funs", "defmodule Solution do\n  def id(x), do: x\nend\n");
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "funs",
            fileName: "funs.exs",
            include: [],
            source: `
            require Grader

            Grader.test "a fun in the arguments" do
              secret = 42
              {:ok, _} = Grader.student_call(Solution.id(%{check: fn x -> x == secret end}))
            end
            `,
          },
        ],
      });
      assert.equal(result.status, "graded");
      const [funs] = result.tests;
      // The grader's mistake, not the submission's.
      assert.equal(funs?.status, "grader_error");
      assert.equal(funs.calls, 0);
      assert.match(funs.detail ?? "", /funs can't be passed to the student VM/);
    });

    void it("transfers only data structures the grader accepts", async () => {
      const spec = jobSpec(
        assignment,
        "structs",
        `
        defmodule Point do
          defstruct [:x, :y]
        end

        defmodule Line do
          defstruct [:from, :to]
        end

        defmodule Solution do
          defmodule State do
            defstruct [:x]
          end

          def set, do: MapSet.new([1, 2])
          def size(set), do: MapSet.size(set)
          def date, do: ~D[2026-12-05]
          def range, do: 1..3//1
          def by_date, do: %{~D[2026-12-05] => 1, ~D[2026-12-06] => 2}
          def bad_range, do: %{__struct__: Range, first: 1, last: "3", step: 1}
          def point, do: %Point{x: 1, y: 2}
          def line, do: %Line{from: 1, to: 2}
          def bad_point, do: %{__struct__: Point, x: 1}
          def exception, do: ArgumentError.exception("no")
          def state, do: %State{x: 1}
        end
        `,
      );
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "structs",
            fileName: "structs.exs",
            include: [
              {
                fileName: "point.ex",
                source:
                  "defmodule Point, do: defstruct [:x, :y]\ndefmodule Line, do: defstruct [:from, :to]",
              },
            ],
            source: `
            use Grader

            transfer_structs([Point])

            test "structs" do
              assert {:ok, set} = student_call(Solution.set())
              assert set == MapSet.new([1, 2])
              assert {:ok, 2} == student_call(Solution.size(set))
              assert {:ok, ~D[2026-12-05]} == student_call(Solution.date())
              assert {:ok, 1..3//1} == student_call(Solution.range())

              assert {:ok, %{~D[2026-12-05] => 1}} ==
                       student_call(Solution.by_date(), return: %{~D[2026-12-05] => :value})

              assert {:ok, %Point{x: 1, y: 2}} == student_call(Solution.point())
              assert {:ok, %{__struct__: %Grader.UnknownAtom{}} = state} =
                       student_call(Solution.state())

              refute is_struct(state)
              assert inspect(state.__struct__) == "#Grader.UnknownAtom<Solution.State>"
            end

            for fun <- [:bad_range, :line, :bad_point, :exception] do
              test Atom.to_string(fun) do
                assert {:error, :protocol_error} = student_call(Solution, fun, [])
                assert {:error, :protocol_error} = student_call(Solution.point())
                Grader.Assertions.fail("Cannot transfer the value.")
              end
            end
            `,
          },
        ],
      });
      assert.equal(result.status, "graded");
      const [structs, ...rejected] = result.tests;
      assert.equal(structs?.status, "passed", structs?.feedback ?? "");
      assert.deepEqual(
        rejected.map(({ name, status, score, feedback, detail }) => [
          name,
          status,
          score,
          feedback,
          detail,
        ]),
        (
          [
            ["bad_range", "Range"],
            ["line", "Line"],
            ["bad_point", "Point"],
            ["exception", "ArgumentError"],
          ] as const
        ).map(([name, struct]) => [
          name,
          "crashed",
          0,
          "Cannot transfer the value.",
          `The VM sent an invalid reply: the reply contains an unsupported or invalid ${struct} struct.`,
        ]),
      );
    });

    void it("rejects replies outside the transfer encoding, and ends the student VM", async () => {
      // A student-side stub replaced at run time answers each call with a crafted reply.
      const spec = jobSpec(
        assignment,
        "forged",
        `
        defmodule Solution do
          # Installed at run time: a submission may not define it.
          @stub ~S"""
          defmodule DpPopcorn.Student do
            def call(_session, payload) do
              reply =
                case payload |> Base.decode64!() |> :erlang.binary_to_term() do
                  {:call, _mod, fun, _args, _shape} -> reply(fun)
                  {:stream_open, _source} -> :erlang.term_to_binary({:ok, 1})
                  # A stream where the item's shape is :value.
                  {:stream_next, _cursor} -> :erlang.term_to_binary({:ok, [{:"$s", 2}]})
                end

              %{payload: Base.encode64(reply)}
            end

            defp reply(:compressed),
              do: :erlang.term_to_binary({:ok, String.duplicate("a", 10_000)}, [:compressed])

            defp reply(:trailing), do: :erlang.term_to_binary({:ok, 1}) <> <<0>>

            defp reply(:too_deep),
              do: :erlang.term_to_binary({:ok, Enum.reduce(1..10_001, 1, &{&1, &2})})

            defp reply(:raw_struct),
              do: :erlang.term_to_binary({:ok, %{__struct__: MapSet, map: %{}}})

            defp reply(:fun_in_struct) do
              a = &{:"$a", Atom.to_string(&1)}
              stream = %{a.(:__struct__) => a.(Stream), a.(:enum) => [1], a.(:funs) => [&Function.identity/1]}
              :erlang.term_to_binary({:ok, stream})
            end

            defp reply(:stream_then_forged),
              do: :erlang.term_to_binary({:ok, [{:"$s", 1}, :raw]})

            # An unsupported struct followed by a stream marker where the
            # shape is :value. Either violation rejects the reply.
            defp reply(:struct_then_forged) do
              a = &{:"$a", Atom.to_string(&1)}
              range = %{a.(:__struct__) => a.(Range), a.(:first) => 1, a.(:last) => 2, a.(:step) => 0}
              :erlang.term_to_binary({:ok, [range, {:"$s", 1}]})
            end

            # No atom has such a name.
            defp reply(:bad_atom), do: :erlang.term_to_binary({:ok, {:"$a", <<255>>}})

            # A stream where the shape is :value.
            defp reply(:stream_in_value), do: :erlang.term_to_binary({:ok, [{:"$s", 1}]})
            defp reply(:stream), do: :erlang.term_to_binary({:ok, {:"$s", 1}})

            # Outcomes only the host decides.
            defp reply(:timeout), do: :erlang.term_to_binary({:error, {:"$a", "timeout"}})

            defp reply(:raise_atom) do
              reason = {{:"$a", "raise"}, {:"$a", "Elixir.ArgumentError"}, "no"}
              :erlang.term_to_binary({:error, reason})
            end

            defp reply(:handle_struct) do
              a = &{:"$a", Atom.to_string(&1)}
              handle = %{a.(:__struct__) => a.(Grader.Handle), a.(:owner) => 1, a.(:id) => 1}
              :erlang.term_to_binary({:ok, handle})
            end

            defp reply(:fine), do: :erlang.term_to_binary({:ok, [{:"$a", "ok"}, {:"$h", 1}]})
          end
          """

          def install do
            Code.compile_string(@stub)
            :ok
          end
        end
        `,
      );
      const forged = [
        "handle_struct",
        "compressed",
        "trailing",
        "bad_atom",
        "raw_struct",
        "fun_in_struct",
        "stream_then_forged",
        "struct_then_forged",
        "stream_in_value",
        "timeout",
        "raise_atom",
      ];
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "forged",
            fileName: "forged.exs",
            include: [],
            source: `
            import ExUnit.Assertions
            require Grader

            Grader.test "valid reply" do
              assert {:ok, :ok} = Grader.student_call(Solution.install())
              assert {:ok, [:ok, %Grader.Handle{id: 1}]} = Grader.student_call(Solution.fine())

              # A key that wouldn't arrive back as it was sent.
              assert_raise ArgumentError, ~r/invalid shape/, fn ->
                Grader.student_call(Solution.fine(), return: %{make_ref() => :value})
              end
            end

            for fun <- ~w(${forged.join(" ")})a do
              Grader.test "#{fun}" do
                assert {:ok, :ok} = Grader.student_call(Solution.install())
                assert {:error, :protocol_error} = Grader.student_call(Solution, fun, [])
                # The student VM is gone.
                assert {:error, :protocol_error} = Grader.student_call(Solution.fine())
                Grader.Assertions.fail("rejected")
              end
            end

            Grader.test "too_deep" do
              assert {:ok, :ok} = Grader.student_call(Solution.install())
              assert {:error, :protocol_error} = Grader.student_call(Solution.too_deep())
              Grader.Assertions.fail("rejected")
            end

            Grader.test "stream item" do
              assert {:ok, :ok} = Grader.student_call(Solution.install())
              assert {:ok, items} = Grader.student_call(Solution.stream(), return: {:stream, :value})
              error = assert_raise Grader.StreamError, fn -> Enum.to_list(items) end
              assert error.reason == :protocol_error
              Grader.Assertions.fail("rejected")
            end
            `,
          },
        ],
      });
      assert.equal(result.status, "graded");
      const [honest, ...rejected] = result.tests;
      assert.equal(honest?.status, "passed", honest?.feedback ?? "");
      const invalid = "The VM sent an invalid reply:";
      assert.deepEqual(
        rejected.map((t) => [t.name, t.status, t.feedback, t.detail]),
        [...forged, "too_deep", "stream item"].map((name) => [
          name,
          "crashed",
          "rejected",
          name === "too_deep"
            ? `${invalid} the reply exceeds the transfer limits (1000000 terms, nested 10000 deep).`
            : name === "handle_struct" || name === "struct_then_forged"
              ? `${invalid} the reply contains an unsupported or invalid ${name === "handle_struct" ? "Grader.Handle" : "Range"} struct.`
              : `${invalid} not in the transfer encoding, or not a reply to the request.`,
        ]),
      );
    });

    void it("enumerates shaped Elixir streams on demand in the student session", async () => {
      const spec = jobSpec(
        assignment,
        "lazy",
        `
        defmodule Solution do
          def items do
            items = Stream.resource(
              fn -> 0 end,
              fn
                3 -> {:halt, 3}
                n ->
                  Process.put(:produced, Process.get(:produced, 0) + 1)
                  {[{n, {:kept, n}}], n + 1}
              end,
              fn _ -> Process.put(:closed, Process.get(:closed, 0) + 1) end
            )
            %{items: items}
          end

          def counts, do: {Process.get(:produced, 0), Process.get(:closed, 0)}

          def slow_items do
            Stream.repeatedly(fn ->
              Process.sleep(500)
              1
            end)
          end
        end
        `,
      );
      const result = await runJob(pool, {
        ...spec,
        graders: [
          {
            kind: "source" as const,
            name: "lazy",
            fileName: "lazy.exs",
            include: [],
            source: `
            use Grader

            test "lazy enumeration" do
              {:ok, handle} = student_call(Solution.items(), return: :handle)
              {:ok, %{items: items}} = student_fetch(handle, %{items: {:stream, {:value, :handle}}})
              assert {:ok, {0, 0}} = student_call(Solution.counts())

              assert [{0, kept}] = Enum.take(items, 1)
              assert {:ok, {:kept, 0}} = student_fetch(kept)
              assert {:ok, {1, 1}} = student_call(Solution.counts())

              assert Enum.map(items, &elem(&1, 0)) == [0, 1, 2]
              assert {:ok, {4, 2}} = student_call(Solution.counts())

              {:ok, %{items: invalid}} = student_fetch(handle, %{items: {:stream, [:value]}})
              error = assert_raise Grader.StreamError, fn -> Enum.to_list(invalid) end
              assert {:shape_mismatch, _} = error.reason
              assert {:ok, {5, 3}} = student_call(Solution.counts())
            end

            test "student budget", timeout: "850ms" do
              {:ok, items} = student_call(Solution.slow_items(), return: {:stream, :value})
              Process.sleep(950)
              assert Enum.take(items, 1) == [1]
              error = assert_raise Grader.StreamError, fn -> Enum.take(items, 1) end
              assert error.reason == :timeout
              Grader.Assertions.fail("observed cumulative stream timeout")
            end

            test "stalled grader", grader_timeout: "1.5s" do
              IO.puts("grader started")
              Process.sleep(:infinity)
            end

            test "after a stalled grader" do
              :ok
            end
            `,
          },
        ],
      });
      // A grader that stalls in one test only fails that test.
      assert.equal(result.status, "graded");
      assert.equal(result.tests[0]?.status, "passed", result.tests[0]?.feedback ?? "");
      assert.equal(result.tests[1]?.status, "timeout");
      assert.equal(result.tests[1].feedback, "observed cumulative stream timeout");
      assert.ok((result.tests[1].studentVmMs ?? 0) >= 850);
      assert.ok((result.tests[1].gradingWallMs ?? 0) > (result.tests[1].studentVmMs ?? 0) + 900);
      assert.equal(result.tests[2]?.status, "grader_timeout");
      assert.match(result.tests[2].detail ?? "", /stalled grader.*1500 ms/);
      assert.equal(result.tests[3]?.status, "passed");
      assert.match(result.log ?? "", /grader started/);
      assert.equal(result.tests[2].studentVmMs, 0);
      assert.equal(
        result.studentVmMs,
        result.tests.reduce((sum, t) => sum + (t.studentVmMs ?? 0), 0),
      );
    });
  },
);
