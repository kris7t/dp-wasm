import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { compileGraders, runJob, type CompiledGrader } from "@dp-wasm/core";
import { jobSpec, loadAssignment, ProcessPool, type Assignment } from "@dp-wasm/node";

const solution = [
  "double(N, Result) :- Result is N * 2.",
  ":- dynamic count/1.",
  "count(0).",
  "bump(Value) :- retract(count(Old)), !, Value is Old + 1, assertz(count(Value)).",
  "work :- check_file, writeln(done).",
  'check_file :- setup_call_cleanup(open("notes.txt", write, S), write(S, ok), close(S)),',
  '              read_file_to_string("notes.txt", Text, []), Text == "ok".',
].join("\n");

void describe("SWI-Prolog in sandbox host processes", () => {
  let directory: string | undefined;
  let pool: ProcessPool | undefined;
  let assignment: Assignment;
  let graders: CompiledGrader[];

  before(async () => {
    pool = new ProcessPool({ jobs: 1 });
    directory = await mkdtemp(join(tmpdir(), "dp-swipl-integration-"));
    await Promise.all([
      writeFile(
        join(directory, "assignment.json"),
        JSON.stringify({
          runtime: "swipl",
          submission: { fileName: "solution.pl", maxSize: 20000 },
          limits: { memory: "64 MiB", graderMemory: "64 MiB", outputSize: 4096 },
          isolation: { student: "reset", grader: "none" },
          graders: [
            {
              name: "public",
              file: "tests.pl",
              include: ["checks.pl"],
              compileOnly: ["oracle.pl"],
            },
          ],
        }),
      ),
      writeFile(
        join(directory, "tests.pl"),
        [
          ":- use_module(library(grader)).",
          ":- use_module('./checks.pl', [equal/2 as same_answer]).",
          ":- use_module('./oracle.pl', [double/2 as expected_double]).",
          ":- use_module(library(lists), [sum_list/2 as check_sum]).",
          "checked_answer(Actual, Expected) :- same_answer(Actual, Expected), check_sum([Actual], Expected).",
          "test(double(N), [forall(member(N, [2, 7])), prepare(expected_double(N, Expected)),",
          "                 true(checked_answer(Actual, Expected)),",
          "                 max_score(2), required(true)]) :-",
          "    student_call((double(N, Answer), Pair = pair(Answer, Answer)),",
          "                 [handle(Pair), ignore(Answer)]),",
          "    student_fetch(Pair, pair(Actual, _)).",
          "test(state(N), [forall(member(N, [1, 2])), true(Value == 1)]) :-",
          "    student_call(bump(Value)).",
          'test(work, [timeout("200ms"), feedback("Work failed.")]) :-',
          '    student_call(work, [on_vm_failure(timeout, score(1, "Work timed out."))]).',
        ].join("\n"),
      ),
      writeFile(
        join(directory, "checks.pl"),
        ":- module(checks, [equal/2]).\nequal(X, Y) :- X == Y.\n",
      ),
      writeFile(
        join(directory, "oracle.pl"),
        ":- module(oracle, [double/2]).\ndouble(N, X) :- X is N * 2.\n",
      ),
    ]);
    assignment = await loadAssignment(directory);
    graders = await compileGraders(
      pool,
      assignment.manifest.runtime,
      assignment.graders,
      assignment.manifest.limits,
    );
  });

  after(async () => {
    await pool?.close();
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  });

  function grade(name: string, source: string, isolation = assignment.manifest.isolation) {
    assert.ok(pool);
    return runJob(pool, { ...jobSpec(assignment, name, source), graders, isolation });
  }

  void it("compiles once, then grades a named submission in fresh student workers", async () => {
    const artifact = new TextDecoder().decode(graders[0]?.artifact);
    assert.match(artifact, /^SWI-Prolog \.qlf file\n/);
    const modules = graders[0]?.modules;
    assert.equal(modules?.length, 1);
    const checks = new TextDecoder().decode(modules[0]);
    assert.match(checks, /^SWI-Prolog \.qlf file\n/);
    assert.match(checks, /checks\.pl/);
    assert.doesNotMatch(checks, /oracle\.pl|expected_double|runtime_case|equal\(X, Y\) :- X == Y/);
    assert.doesNotMatch(artifact, /oracle\.pl|expected_double|forall|equal\(X, Y\) :- X == Y/);
    const result = await grade(
      "named",
      ":- module(solution, [double/2, bump/1, work/0]).\n" + solution,
    );
    assert.equal(result.status, "graded");
    assert.equal(result.score, 7, JSON.stringify(result.tests));
    assert.deepEqual(
      result.tests.map(({ status }) => status),
      Array.from({ length: 5 }, () => "passed"),
    );
    assert.equal(result.tests.at(-1)?.stdout, "done\n");
    assert.equal(result.tests[0]?.required, true);
  });

  void it("shares identical include QLFs across scripts but keeps different builds separate", async () => {
    assert.ok(pool);
    const shared = {
      fileName: "shared.pl",
      source: ":- module(shared, [answer/1]).\nmake_answer.",
    };
    const extra = { fileName: "extra.pl", source: ":- module(extra, [other/0]).\nother." };
    const sources = [42, 42, 43].map((answer, i) => ({
      kind: "source" as const,
      name: "grader" + String(i),
      fileName: "grader" + String(i) + ".pl",
      include: i === 1 ? [extra, shared] : [shared],
      compileOnly: [
        {
          fileName: "expansion.pl",
          source: [
            ":- module(expansion, []).",
            ":- multifile user:term_expansion/2.",
            "user:term_expansion(make_answer, answer(" + String(answer) + ")).",
          ].join("\n"),
        },
      ],
      source: ":- use_module('./shared.pl').\ntest(check) :- answer(" + String(answer) + ").",
    }));
    const compiled = await compileGraders(pool, "swipl", sources, assignment.manifest.limits);
    const [first, second, third] = compiled;
    const part = first?.modules?.[0];
    assert.ok(part);
    assert.equal(second?.modules?.[1], part);
    assert.ok(third?.modules?.[0]);
    assert.equal(third.modules[0].byteLength, part.byteLength);
    assert.notDeepEqual(third.modules[0], part);
    const result = await runJob(pool, {
      ...jobSpec(assignment, "shared", solution),
      graders: compiled,
    });
    assert.deepEqual(
      result.tests.map((test) => test.status),
      ["passed", "passed", "passed"],
    );
  });

  void it("keeps split helpers available when a job compiles its own grader", async () => {
    assert.ok(pool);
    const result = await runJob(pool, {
      ...jobSpec(assignment, "inline", "answer(42)."),
      graders: [
        {
          kind: "source",
          name: "inline",
          fileName: "tests.pl",
          source: ":- use_module('./checks.pl').\ntest(check) :- check.",
          include: [
            {
              fileName: "checks.pl",
              source: [
                ":- module(checks, [check/0]).",
                ":- use_module(library(grader)).",
                ":- use_module('./values.pl').",
                "check :- expected(X), student_call(answer(X)).",
              ].join("\n"),
            },
            { fileName: "values.pl", source: ":- module(values, [expected/1]).\nexpected(42)." },
          ],
        },
      ],
    });
    assert.equal(result.status, "graded");
    assert.equal(result.score, 1, JSON.stringify(result.tests));
  });

  void it("rejects a runtime dependency on a compile-only module during grader compilation", async () => {
    assert.ok(pool);
    const grader = assignment.graders[0];
    assert.ok(grader);
    await assert.rejects(
      compileGraders(
        pool,
        assignment.manifest.runtime,
        [{ ...grader, source: "test(bad) :- oracle:double(2, 4)." }],
        assignment.manifest.limits,
      ),
      /tests\.pl:1:.*oracle:double\/2/,
    );
  });

  void it("loads a bare submission and retains its dynamic state with no isolation", async () => {
    const result = await grade("bare", solution, { student: "none", grader: "none" });
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.tests.map(({ status }) => status),
      ["passed", "passed", "passed", "failed", "passed"],
    );
  });

  void it("transfers student, grader and helper QLFs between separate sandbox host processes", async () => {
    const result = await grade("process", solution, { student: "process", grader: "process" });
    assert.equal(result.status, "graded");
    assert.equal(result.score, 7, JSON.stringify(result.tests));
  });

  void it("rejects a syntax error even when qcompile emits an artifact", async () => {
    const result = await grade("broken", "double( .\n" + solution);
    assert.equal(result.status, "compile_error");
    const [error] = result.compile.diagnostics;
    assert.match(error?.message ?? "", /syntax error/i);
    assert.equal(error?.from?.line, 1);
    assert.deepEqual(result.tests, []);
  });

  void it("terminates a busy student worker at the call budget", async () => {
    const result = await grade("busy", solution.replace("check_file, writeln(done)", "work"));
    assert.equal(result.status, "graded");
    const test = result.tests.at(-1);
    assert.equal(test?.status, "timeout", JSON.stringify(result.tests));
    assert.equal(test.score, 0);
    assert.equal(test.feedback, "Work timed out.");
  });

  void it("bounds student output even when it contains no newline", async () => {
    const result = await grade(
      "output",
      solution.replace("check_file, writeln(done)", "format('~40000c', [120])"),
    );
    assert.equal(result.status, "graded");
    const test = result.tests.at(-1);
    assert.equal(test?.status, "crashed", JSON.stringify(result.tests));
    assert.equal(test.score, 0);
    assert.equal(test.feedback, "Work failed.");
    assert.equal(test.detail, "Output limit exceeded.");
    assert.equal(Buffer.byteLength(test.stdout ?? ""), 4096);
  });

  void it("keeps repeated labels independent and reports byte overflow to the handler", async () => {
    assert.ok(pool);
    const spec = jobSpec(assignment, "repeated", "big(S) :- format(string(S), '~70000c', [120]).");
    const result = await runJob(pool, {
      ...spec,
      limits: { ...spec.limits, payloadBytes: 65536 },
      isolation: { student: "none", grader: "none" },
      graders: [
        {
          kind: "source",
          name: "repeated",
          fileName: "tests.pl",
          include: [],
          source: `
          :- use_module(library(grader)).
          test("same", [forall(member(N,[1,2,3])), max_score(N),
                        prepare(format(string(S), "case ~d", [N])), feedback(S)]) :-
              ( N == 2 -> student_call(big(_Value), [on_vm_failure(protocol_error, "Too large.")])
              ; student_call(true), require(N == 3)
              ).
        `,
        },
      ],
    });
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.tests.map(({ name, status, score, maxScore, feedback }) => [
        name,
        status,
        score,
        maxScore,
        feedback,
      ]),
      [
        ["same", "failed", 0, 1, "case 1"],
        ["same", "crashed", 0, 2, "Too large."],
        ["same", "passed", 3, 3, undefined],
      ],
    );
    assert.match(result.tests[1]?.detail ?? "", /payload limit/);
  });

  void it("ends the student VM on unsupported or oversized term transfers", async () => {
    assert.ok(pool);
    const spec = jobSpec(
      assignment,
      "transfer-limits",
      `
        :- use_module(library(clpfd)).
        attributed(X) :- X #> 0, X #< 5.
        deep(0, leaf) :- !.
        deep(N, node(Inner)) :- Next is N-1, deep(Next, Inner).
      `,
    );
    const result = await runJob(pool, {
      ...spec,
      isolation: { student: "none", grader: "none" },
      graders: [
        {
          kind: "source",
          name: "transfer-limits",
          fileName: "transfer.pl",
          include: [],
          compileOnly: [],
          source: `
            :- use_module(library(grader)).

            test(attributed) :- student_call(attributed(_Named)).

            test(fetch) :-
                student_call(attributed(H), [handle(H)]),
                student_fetch(H, _Value, [on_vm_failure(protocol_error, score(1, "Cannot fetch."))]).

            test(oversized) :-
                student_call(deep(10000, _Deep), [on_vm_failure(protocol_error, too_deep)]).

            too_deep :-
                student_call(true, [on_vm_failure(protocol_error, true)]),
                fail_test("Too deep.").

            test(handle_large) :-
                student_call(deep(10000, H), [handle(H)]), student_call(nonvar(H)).
          `,
        },
      ],
    });
    assert.equal(result.status, "graded");
    assert.deepEqual(
      result.tests.map(({ name, status, score, feedback }) => [name, status, score, feedback]),
      [
        ["attributed", "crashed", 0, "The student VM returned an invalid reply."],
        ["fetch", "crashed", 0, "Cannot fetch."],
        ["oversized", "crashed", 0, "Too deep."],
        ["handle_large", "passed", 1, undefined],
      ],
    );
    for (const test of result.tests.slice(0, 2)) {
      assert.match(test.detail ?? "", /attributed variable that cannot be transferred by value/);
    }
    assert.match(result.tests[2]?.detail ?? "", /exceeds the transfer limits/);
    assert.equal(result.tests[2]?.calls, 2);
  });
});
