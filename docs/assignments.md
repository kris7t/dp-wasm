# Writing assignments

An assignment is a directory with a manifest, `assignment.json`, and grader
scripts. [examples/elixir/fib](../examples/elixir/fib) is a complete example:

```
examples/elixir/fib/
  assignment.json      # runtime, limits, submission constraints, graders
  public.exs           # grader with public test cases (may be shipped to browsers)
  hidden.exs           # grader with hidden test cases (server only)
  lib/fib_checks.ex    # support code included by both graders
  lib/fib_reference.ex # reference solution, compile-only: computes expected answers
```

## Manifest

```jsonc
{
  "runtime": "popcorn",
  "submission": { "fileName": "solution.exs", "maxSize": "100 kB" },
  // Every limit is optional; these are the defaults.
  "limits": {
    "compileTimeout": "10s",
    "loadTimeout": "5s",
    "testTimeout": "2s", // student VM time per test; a test may lower it
    "graderTimeout": "15s", // grader wall time per test; a test may override it
    "graderCompileTimeout": "1m", // compiling a grader, with what its top level computes
    "jobTimeout": "2m",
    "memory": "256 MiB", // Popcorn: 64 MiB to 2 GiB, in whole MiB
    "graderMemory": "512 MiB",
    "outputSize": "64 KiB", // student output, for the compilation and for each test
    "payloadSize": "1 MiB", // a call payload or reply, or a compiled submission
    "graderArtifactSize": "16 MiB", // a compiled grader, with the expected answers it embeds
  },
  // How tests are kept apart in student and grader VMs (see Isolation).
  "isolation": { "student": "vm", "grader": "reset" },
  // Settings for every grader: these files come before each grader's own, and the
  // minimum score applies to each grader that doesn't set its own (null for none).
  "allGraders": {
    "include": ["lib/fib_checks.ex"],
    "compileOnly": ["lib/fib_reference.ex"],
  },
  "graders": [
    { "name": "public", "file": "public.exs", "visibility": "public" },
    { "name": "hidden", "file": "hidden.exs", "visibility": "hidden", "minScore": "40%" },
  ],
}
```

- **Durations** are strings such as `"500ms"` and `"2m"`, or integer
  milliseconds. **Sizes** are strings such as `"100 kB"` and `"64 KiB"`, or
  integer bytes.
- **Memory limits** must be ones the runtime enforces exactly. Popcorn accepts
  64 MiB to 2 GiB in whole MiB. SWI-Prolog accepts 17.5 MiB to 2 GiB in
  64 KiB increments.
- **`include`**: support files compiled in order, before the grader script,
  into the compiled grader.
- **`compileOnly`**: files compiled first and used only while the grader
  compiles, e.g. a reference solution computing expected answers. They are not
  part of the compiled grader, which must not call them.
- **`minScore`**: what the grader's tests must score together for it to pass
  (see [Verdicts](#verdicts)), in points or as a percentage of the grader's
  maximum, e.g. `"40%"`.
- **`visibility`**: `"public"` means the compiled grader may be shipped to
  browsers for a pre-submission check, including runtime code from its
  included files and those in `allGraders`. Code only hidden graders need belongs in files only they
  include. A grader is hidden unless it says otherwise.

**Which graders count is up to whoever runs the grading, not the manifest.**
Visibility doesn't affect scoring: `dp-grade -g hidden` scores only the hidden
grader's tests, and by default all graders run, in manifest order.

### Isolation

`isolation` sets how a job's tests are kept apart, for student and grader VMs
each; `dp-grade --student-isolation` and `--grader-isolation` override it.
Reusing a VM saves booting one per test (about 0.6 CPU-seconds), which dwarfs a
test that runs for milliseconds.

| Mode      | Each test runs in                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------ |
| `process` | a fresh VM in a sandbox process of its own; for student VMs, compiling the submission gets one too                       |
| `vm`      | a fresh VM (the default for student VMs)                                                                                 |
| `reset`   | the VM of the test before, after undoing what that test left behind (the default for grader VMs; `vm` where unsupported) |
| `none`    | the VM of the test before, as that test left it                                                                          |

A Popcorn reset stops the applications the test started, kills the processes
it started (taking their ETS tables and registered names with them), deletes
modules defined since, and restores the application environment. Persistent
terms, files written and atoms are not undone; only code that keeps state on
purpose notices. The VM of a test that failed (crashed, timed out, exceeded its output
limit, or the grader failed or timed out) is never reused.

SWI-Prolog uses a fresh VM for `reset`. With `none`, dynamic predicates and
files can persist between tests, while open bridge queries belong to one test.

Only `process` protects against a submission that keeps state on purpose: in
the other modes, all of a job's student VMs share one sandbox process, which
the submission may take over. With `vm`, `reset` or `none`, don't let a test
show the submission an answer a later test asks for. `process` costs about
0.4 s more per test than `vm` with 2 CPUs per job, for starting the process.
It keeps tests apart only where nothing a submission starts or creates can
outlive its process: in the container image, or natively with the sandbox
helper and Landlock (see the [README](../README.md#sandboxing-outside-docker)).

The in-browser runner has no `process` isolation: it runs `process` as `vm`,
the result's `isolation` says so, and `dp-grade --bundle` warns about it.
Browser results don't count towards grades.

## Elixir graders

```elixir
use Grader

# The top level runs once, when the grader is compiled; test bodies run for
# each submission, with the values of the variables they use captured.
for n <- [0, 1, 20] do
  expected = FibReference.fib(n) # a compile-only reference solution

  test "fib(#{n})" do
    assert ^expected = student_call!(Solution.fib(n))
  end
end

test "stack keeps its state", max_score: 2, timeout: "500ms" do
  # student_call! fails the test unless the call succeeds.
  s = student_call!(Solution.new_stack(), return: :handle)
  s = student_call!(Solution.push(s, 1), return: :handle)
  s = student_call!(Solution.push(s, 2), return: :handle)
  # Keep the second element of the result in the student VM.
  assert {2, _s} = student_call!(Solution.pop(s), return: {:value, :handle})
end

test "naturals is a lazy stream" do
  naturals = student_call!(Solution.naturals(), return: {:stream, :value})
  assert Enum.take(naturals, 3) == [0, 1, 2]
end
```

### Scripts and tests

`use Grader` imports the test macro, student operations, struct registration,
and grading assertions and verdict helpers. The same setup works in
included modules and compile-only test generators.

Test names are display labels and may repeat.

A grader script is a module body. Its top level runs once, when the grader is
compiled, without a submission: it can compute test inputs and expected
answers, define helper functions, and register tests, but must not call the
student VM. Compile-only modules aren't part of the compiled grader, so a
public grader contains the expected answers its tests need but not the
reference solution; a run-time call into them is a compile error.

`test name, opts do body end` registers a test. It works in loops
and other top-level expressions, and in macros and functions the top level
calls, e.g. from a compile-only file. The body runs for each submission, with
the variables it uses captured at registration; these and the options must be
plain data (no pids, references, ports or funs).

| Option           | Meaning                                                                         |
| ---------------- | ------------------------------------------------------------------------------- |
| `max_score`      | points for the test                                                             |
| `required`       | `true` if the test must pass, or a score it must reach, for its grader to pass  |
| `timeout`        | student VM time, e.g. `"500ms"`; at most `limits.testTimeout`                   |
| `grader_timeout` | grader wall time, e.g. `"30s"`; overrides `limits.graderTimeout`                |
| `feedback`       | fallback feedback for a failed or incomplete test; `nil` suppresses diagnostics |

Durations may also be integer milliseconds, e.g. `:timer.seconds(2)`.

### Calling the submission

- **`student_call(Solution.fun(args), opts)`** calls the submission in the
  test's student VM and returns `{:ok, value}` or `{:error, reason}`.
  `student_call(mod, fun, args, opts)` takes a computed function. Arguments
  are data and handles of the same test; funs are rejected, because the
  submission could read their code and captured variables. The argument
  list and result shape are checked against the transfer size and depth
  limits before the request is sent. Exceeding these limits raises a
  grader error.
- **`return:`** is the result's shape (below), `:value` by default.
- **`student_fetch(handle, shape)`** transfers a kept value later, without
  running student code.
- **`student_call!` and `student_fetch!`** return the value, or finish the test
  with zero credit, including from a child process belonging to the test.
  They use the test's fallback feedback or a diagnostic describing the
  operation, e.g. `Solution.fib(-1) raised ArgumentError: negative`.
  Use `student_call` or `student_fetch` to handle the tagged result yourself.

The error reason is one of `{:raise, "ArgumentError", message}`,
`{:throw, text}`, `{:exit, text}`, `{:shape_mismatch, preview}`,
`{:invalid_handle, id}`, `:session_lost` (the session process died),
`:timeout`, `:crashed`, `:output_limit` or `:protocol_error`. A function the
submission lacks fails with `{:raise, "UndefinedFunctionError", message}`.
After `:timeout`, `:crashed`, `:output_limit` or `:protocol_error`, the student
VM is gone: later calls in the test fail the same way, and the recorded VM
failure takes precedence over the test's verdict. `:protocol_error` means
the grader couldn't accept the reply. The test's detail identifies an
unsupported value, an exceeded payload or transfer limit, or a malformed
reply.

All calls of a test run in the same student process, so state kept between
calls stays in the VM. Grader helpers can call the submission from the test
body, a process it spawns, or an Elixir task it starts, including through a
`Task.Supervisor`. A pre-existing process that merely receives a message from
the test has no test context.

### Shapes

A shape says which parts of a result are transferred to the grader and which
stay in the student VM as handles. Handles can be passed to later calls of the
same test.

| Shape               | Applies to             | Effect                                  |
| ------------------- | ---------------------- | --------------------------------------- |
| `:value`            | anything               | transferred as data                     |
| `:handle`           | anything               | kept in the student VM                  |
| `:ignore`           | anything               | dropped                                 |
| `{:value, :handle}` | tuples                 | a shape per element                     |
| `%{count: :value}`  | maps, structs          | only the listed keys                    |
| `[:handle]`         | lists                  | the shape for each element              |
| `{:stream, :value}` | enumerables (anywhere) | a lazy enumerable, one item per request |

A result that doesn't fit its shape fails the call with `shape_mismatch`. The
keys of a map shape must be data that arrives back as it was sent: atoms,
numbers, binaries, lists, tuples and maps of them, and the structs that are
transferred (below), such as `Date`; not handles, other structs, pids,
references, ports or funs.

A stream can be used with `Enum` and `Stream` inside the test; each traversal
starts the student's enumerable anew, and halting it closes the student's side.
A failing student stream raises `Grader.StreamError`.

Values transferred as data are decoded safely:

- Atoms the grader doesn't know arrive as `%Grader.UnknownAtom{}`. A grader
  can only expect atoms it mentions itself, so that is enough.
- Pids, references, ports and funs become handles.
- Structs are restored only for `MapSet`, `Range`, `Date`, `Time`,
  `NaiveDateTime` and `DateTime` (ISO calendar) with valid fields, and for
  structs the grader script lists with `transfer_structs/1`, and only
  with exactly their keys. Other structs of known modules and structs with
  invalid fields cause a terminal `:protocol_error`. Structs whose modules
  the grader doesn't know arrive as plain maps.
- A transferred value can have at most 1,000,000 terms, nested at most 10,000
  deep; a larger one fails the call with `:protocol_error`, with a detail
  that says so.

`transfer_structs([Point])` at the top level of a grader script lets
transferred values contain `%Point{}`, defined in the grader script or an
included file. Only the keys are checked: the fields hold whatever the
submission put in them, and the grader VM runs the struct's protocol
implementations, such as `Inspect` when an assertion fails, on them. List only
structs whose implementations handle any data.

### Scoring

A test that completes normally earns full credit. Its last expression's
value is discarded. A failed assertion or a failing student stream scores
zero by default.

The ExUnit-style assertions imported by `use Grader` support grading
actions. The usual one-argument assertions and refutations work as in
ExUnit. Match assertions with a message or verdict also preserve bindings.
For example:

```elixir
test "solve and validate", max_score: 2 do
  assert {:ok, solution} = student_call(Solution.solve(input)), "Could not solve."
  assert valid_structure?(solution), score(1, "Invalid structure.")
  assert solution == expected
end
```

An assertion's failure action may call a verdict helper, or produce a
feedback string (zero credit) or a verdict term. The assertion evaluates
the action only if its check fails. For example, `assert valid?(value), score(1)`
awards one point and uses the failed assertion's diagnostic or test
fallback feedback. The action-taking forms are macros, including those
of the numerical and exception assertions.
The receive assertions and delta checks accept the action in their usual
message argument. Use `assert_raise(exception, fun, action)` or
`assert_raise(exception, expected_message, fun, action)` for a
graded exception assertion. The ordinary `ExUnit.Assertions` API also
remains available.

`pass()`, `fail()`, `fail(feedback)`, `score(points)` and
`score(points, feedback)` from `Grader.Assertions` finish the test
immediately. `finish_test(verdict)` accepts the terms `:pass`,
`:fail`, `{:fail, feedback}`, `{:score, points}` and
`{:score, points, feedback}` directly. Grading assertions, unsuccessful
`student_call!` and `student_fetch!` operations, and early verdicts also
finish the test from child processes belonging to it. The first verdict received by the
runner decides the test, and the runner stops the test's execution process
when a child finishes it.
Terminal student VM failures keep their recorded status and zero score.
An early verdict in the test's execution process unwinds it via a throw,
so its `after` blocks run and a catch-all handler can intercept it.
A child reporting a verdict waits for teardown. The runner kills the
execution process in this case, which can bypass its `after` blocks.
Other processes may survive under `none` isolation, but lose access to
the completed test's student VM. Reset or VM teardown cleans up according
to the configured isolation level.

Ordinary exceptions, including assertions from `ExUnit.Assertions`, in a
child process follow Elixir's usual link, monitor and task semantics. A
linked child can cause the execution process to exit before it reports a
verdict, and an unlinked child's exception may go unnoticed. Use
`Grader.Assertions` for grading checks in child processes and wait for
the tasks whose results the test depends on.

Feedback supplied explicitly by a verdict or grading assertion is preserved,
even for a score that reaches the maximum. Use `fail(nil)`,
`score(points, nil)`, `{:fail, nil}` or `{:score, points, nil}`
to suppress feedback. Otherwise, a non-passing test uses its `feedback:`
option or, if absent, any generated diagnostic. Set `feedback: nil` to
omit the default diagnostic.

Other exceptions, throws and exits that unwind the test body, including
errors raised for invalid verdicts, produce status `grader_error` and a
score of zero. The test's detail says where in the grader it happened.
`dp-grade` flags grader errors for review.

So check what the student VM returns with assertions:
`assert 55 = student_call!(Solution.fib(10))`. A bare match would raise
`MatchError` when a submission returns something else, which reads as a
mistake in the grader. A test that only calls `student_call!` checks
successful execution. Use an assertion or a branch on the tagged result
from `student_call` and `student_fetch` to check the returned answer.

Award marks only for behaviour the grader observes through calls, never for
what the student VM claims about the submission.

Scores are exact to a millionth of a point: declared ones (`max_score`, a
required score, `minScore`) may have at most 6 decimal places, and computed
ones are rounded to one.

## Prolog graders

Set `"runtime": "swipl"` and use a `.pl` submission filename. A submission
can declare a module or contain bare Prolog predicates. The grader calls
unqualified goals in the submission's module.

```prolog
:- use_module(library(grader)).

test(double(N), [
    forall(member(N, [2, 7])),
    prepare(reference:double(N, Expected)),
    true(Actual == Expected),
    max_score(2)
]) :-
    student_call(double(N, Actual)).
```

Put the reference module and other build-only helpers in `compileOnly`.
Runtime helper predicates can be defined directly in the grader script or
in files listed in `include`. Import modules from those files with
`use_module/1` or `use_module/2`. The build writes one Quick Load File (QLF)
for the script's prepared cases and local helpers, plus one QLF per file
in `include`. Graders can share identical compiled helpers. Each grader's
`graderArtifactSize` limit covers its script and all its includes, even
when shared. The build hook, test declarations and compile-time goals run
during the build. The grader's original source files are unnecessary at
run time.

The grader computes `Expected` during compilation. `student_call/1` binds
`Actual` and preserves the student's choice points. A `true(Check)` test
requires both the body and the check to succeed without a choice point.
Use `test(Name) :- Body` for a test with no options, where the body must
succeed deterministically. Use `all(Actual == List)`
to check every answer in order or `set(Actual == List)` to check distinct
answers. Use `fail` to expect exhaustion without an answer.
See the [Prolog grader design](architecture.md#prolog-librarygrader)
for the expectation and feedback rules.

Test names may be strings, atoms or ground terms such as `fib(7)`.
Names are display labels and can repeat, so a group of generated cases
can share one human-readable name without revealing the inputs.

```prolog
test("Large Fibonacci numbers", [
    forall(member(N, [50, 100])),
    prepare(reference:fib(N, Expected)),
    true(Actual == Expected)
]) :-
    student_call(fib(N, Actual)).
```

For programmatic registration, the compiler calls an optional
`build_tests/0` hook after collecting the declarations. Use
`register_test(Name, Options, Body)` in this hook or a build-only helper.
It accepts the same options and expands `forall(Generator)` each time
it is called. To compute a different display name for each generated
input, bind the name in the generator, for example
`forall((member(N, [1, 2]), format(string(Name), "Case ~d", [N])))`.

### Checking student answers

Use `require(Goal)` for a check that should stop the test on failure.
It preserves successful bindings and choice points. On failure it awards
zero and supplies a diagnostic. Use a unification to unpack an answer or
`==/2` to check two terms without binding them. Exceptions propagate normally.
`require(Goal, Action)` uses the same actions as `on_exception`. On failure,
a feedback string acts as `fail_test(Message)`. A callable action runs as
an ordinary grader goal and gives the result of the requirement. Use
`fail_test` to finish with zero and `fail` for logical failure. For example,
`require(find_key(Pair, Key), Key = fallback)` binds the default key if
`find_key/2` fails.

A bare `score(Points)` or `fail_test` called during a failure action
inherits the diagnostic of the failed check, including through a helper
predicate. Explicit feedback, including `none`, takes precedence, followed
by the test's `feedback(...)` option. Nested failure actions use the
innermost diagnostic. When an action returns a solution, subsequent
goals run with the enclosing diagnostic again.

```prolog
test(pair, [max_score(2)]) :-
    student_call(make_pair(Pair)),
    require(Pair = pair(Key, Value), "Expected a pair."),
    require(Key == first, score(1, "The pair has the wrong key.")),
    require(Value == 42).
```

Check the shape and type of student values before using them in operations
that can throw. For example, put
`require(number(Actual), "Expected a number.")` before an arithmetic
comparison. If the comparison throws in the grader, it produces a grader
error even when it is inside `require/1` or `require/2`.
Use `all/1` or `set/1` when the test needs to check multiple solutions.

Call `score/1`, `score/2`, `pass/0`, `fail_test/0`, or `fail_test/1` to
finish the test immediately. `finish_test(Verdict)` also accepts a computed
verdict. These goals work in ordinary test bodies and in exception handlers.

The `feedback(Text)` option must be a string or the atom `none` when the
case is prepared during grader compilation. The compiler rejects an unbound
feedback option. For feedback computed during the test, use `score(Points, Text)`,
`fail_test(Text)` or `finish_test(Verdict)`. Explicit `none` suppresses
feedback. Test-level `feedback(none)` suppresses implicit diagnostics.

### Handling student exceptions

An uncaught student exception earns zero. The test reports the exception
unless it has fallback feedback or `feedback(none)`. A student goal with no
solutions or a fetch pattern that does not match fails as an ordinary Prolog
goal. Use `[fail]` to test for that outcome.

`student_call/2` accepts these options for exceptions thrown by student
goals.

| Option                               | Effect                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| `on_exception("Invalid slot.")`      | Finish with zero and the supplied feedback.                                  |
| `on_exception(fail_test)`            | Finish with zero and use fallback feedback or the exception diagnostic.      |
| `on_exception(fail_test(none))`      | Finish with zero and omit feedback.                                          |
| `on_exception(score(1))`             | Finish with one point and use fallback feedback or the exception diagnostic. |
| `on_exception(score(1, "Feedback"))` | Finish with one point and the supplied feedback.                             |
| `on_exception(pass)`                 | Finish with full credit.                                                     |

`on_exception(Action)` is shorthand for `on_exception(_, Action)`. Both
forms accept a grader goal or a feedback string. A string acts as
`fail_test(Message)`. A goal runs as written, with its normal module
qualification. `on_exception(fail)` converts an exception into logical
failure. Use
`on_exception(Pattern, Action)` to match a specific exception or bind
variables from the exception for your goal. An unmatched exception keeps
its student attribution.
This test passes when the student throws the specified exception.

```prolog
test(reject_invalid_slot, []) :-
    student_call(schedule(-1, _), [on_exception(error(domain_error(slot, -1), _), pass)]),
    fail_test("Expected the student to reject slot -1.").
```

Use `on_exception(Exception, handle_error(Exception))` to give a grader
helper the entire exception. The success or failure of a handler goal becomes
the call's result. A `fail_test` or `score(Points)` verdict from the handler
or a helper it calls inherits the student exception's diagnostic, with the
same feedback precedence as `require/2`. An uncaught exception raised by the
handler produces a grader error. A handler can explicitly forward the original
exception with `rethrow_student(Exception)` to retain student attribution.
Direct `catch/3` also works. Catch specific exceptions so errors from your
own checks can reach the grader. A catch-all can intercept both grader errors
and early verdicts from `require` or `finish_test/1`.

Copying a cyclic term, attributed variable or opaque blob from the student
by value causes a terminal `protocol_error`. If an answer contains a
constrained variable, request it as a handle or compute an ordinary value
in the student VM and transfer that value.

A transferred term can contain at most 1,000,000 terms, nested at most
10,000 levels deep, including the elements and tail of a list and the tag,
keys and values of a dict. A larger student reply causes a terminal
`protocol_error` with a diagnostic identifying the transfer limit.
Flat lists occupy one nesting level. A reply whose encoded size exceeds
`payloadSize` also triggers `protocol_error`. The VM memory limit still applies.

Dicts with known atom names in their keys and tag are restored as ordinary
Prolog dicts. Unknown atom names are represented by `'$dp_unknown_atom'(Text)`.
A dict with an unknown key or tag instead arrives as
`'$dp_unknown_dict'(Tag, Pairs)`, where `Pairs` is a list of key-value pairs.
The unknown names can be passed back to the student, including inside the
dict, without creating atoms in the grader.

### Handling student VM failures

When the student VM times out, crashes, exceeds its output limit, or returns
an unsupported, oversized or malformed reply, the host stops it and records
a timeout or crash with zero credit. The grader can still provide feedback
within its own time budget.

Both `student_call/2` and `student_fetch/3` accept `on_vm_failure(Reason, Action)`
with the same action syntax as `on_exception`. The reason is one of
`timeout`, `crashed`, `output_limit` or `protocol_error`.
`on_vm_failure(Action)` handles any of these reasons. Without a matching
handler, the test finishes with its fallback feedback or a diagnostic.

```prolog
test(large_schedule, [timeout("200ms"), feedback("Could not solve the large case.")]) :-
    student_call(schedule(10000, Schedule), [
        on_vm_failure(timeout, "The solver took too long."),
        on_exception("The solver raised an exception.")
    ]),
    require(valid_schedule(Schedule)).
```

The host retains its status and zero score even if the handler produces
`pass` or `score/2`. Explicit feedback is preserved, and `fail_test(none)`
suppresses feedback. An ordinary grader goal can compute feedback using
the bound reason. If it returns, subsequent student calls and fetches in
the same test encounter the same VM failure. The student-side cursors and
held terms are gone.

The bridge applies the test's fallback feedback or a VM-failure diagnostic
when a deferred cursor close encounters a VM failure.
Host process losses and grader deadlines are handled by the coordinator.
Invalid outgoing requests, such as a request exceeding the payload limit,
raise `error(grader_request_error(Detail), _)` in the grader, where
`Detail` is a string. An uncaught exception of this form produces a grader
error at the test's source location. Ordinary `catch/3` can handle it.
The student-specific `on_exception` and `on_vm_failure` handlers do not
handle these exceptions.

### Keeping terms in the student VM

Use `handle(Variable)` in `student_call/2` to keep a term in the student VM.
This lets you query and refine a term with CLP(FD) constraints across calls.
`student_fetch(Handle, Pattern)` matches the held term and binds the pattern
variables. Use `student_fetch/3` with `handle(Variable)` to keep a matching
subterm. Bare `_` in a source-written call matches without transferring a
value.

A pattern mismatch fails as an ordinary goal, allowing backtracking or a
test with the `[fail]` expectation. `on_mismatch(Action)` can run a grader
goal or finish with a verdict or feedback string, using the same action
syntax as `require/2`. For example,
`student_fetch(H, pair(a, X), [on_mismatch("Expected a pair with key a.")])`
finishes with zero and the supplied message on mismatch. The ordinary
logical failure remains available with `on_mismatch(fail)`. An action
that recovers can bind pattern variables itself. Implicit feedback for a
verdict from the handler describes the failed match. Use
`on_vm_failure` for VM failures.

```prolog
test(first_field, [true(Key == k)]) :-
    student_call(make_pair(Pair), [handle(Pair)]),
    student_fetch(Pair, pair(Key, _)).
```

Handles follow refinements on the current grader branch. Backtracking
restores earlier bindings. Use `detach(Handle, Copy)` or a `detached(Variable)`
output to work on an independent snapshot. Handles are valid within one test.

### Diagnosing a grader

Read the individual test's `status`, `feedback`, and `detail` in the grading
result. They tell you whether to look at the submission, your grader, or the
sandbox.

| Test status                 | What to look at                                                                                                                              |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `failed`                    | A check failed, the test awarded partial credit, or a student exception went uncaught. Look at `feedback` when present.                      |
| `grader_error`              | An uncaught grader exception or an invalid grader verdict. Look at `detail` for the exception and the test's source location when available. |
| `timeout` or `crashed`      | The student VM reached a limit, stopped unexpectedly, or returned an invalid reply. The sandbox records the outcome and reason in `detail`.  |
| `grader_timeout` or `error` | The grader ran out of wall time, or the test could not complete because of a job or host failure. Look at `detail`.                          |

When a cut closes several student calls, cleanup runs from the innermost
call outwards. The first student cleanup exception surfaces at the next
bridge operation or when the test finishes. An uncaught exception can fail
the test with student attribution.
VM failures keep the host's recorded status. Use `on_vm_failure` or
`feedback/1` to customize their feedback.

Before using a grader for marks, run it against a known-good submission and
against small submissions that return a wrong answer, have no solution, or
throw a student exception. Check that the good submission earns the expected
score and that each bad submission gets the intended failure, score, and
feedback. Investigate `grader_error` and `grader_timeout` before using the
results. The [Prolog Fibonacci example](../examples/prolog/fib) shows a local
grading run with correct and incorrect submissions.

The build checks that each `prepare(Goal)` succeeds without a choice point.
It also loads the compiled grader in a fresh VM and checks statically
resolvable grader calls, including calls in test checks and exception
handlers. Define runtime helpers in the grader script or `include`. Use
`compileOnly` for helpers that compute expected answers during preparation.
Run the tests to exercise dynamically computed goals, student calls and
handler branches.

## Verdicts

Each grader, and the job as a whole, gets a verdict:

| Verdict  | When                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| `passed` | every required test passed or reached its required score, and the tests together reached `minScore`           |
| `failed` | a criterion wasn't met, or the submission didn't compile; `reasons` say which                                 |
| `error`  | a test ended with `grader_error`, `grader_timeout` or `error`, or the job failed; `reasons` say what happened |
| `none`   | the grader has no required tests and no `minScore`                                                            |

An error gives no verdict, whatever the other tests did, since it might hide
what the submission did. The job's verdict is `error` if any grader's is, else
`failed` if any grader's is, else `passed` if any grader's is, else `none`.

A minimum above the grader's maximum, or a percentage of a grader whose tests
score no points, is refused when the grader is compiled.

A verdict doesn't change the scores: what a failed verdict means for the grade
is up to the course.

## Results

`dp-grade` writes an array of these, one per submission. The results are for
teachers only: they contain hidden test names (which may reveal their inputs),
grader feedback and log, and student output.

```ts
interface JobResult {
  submission: string; // the path as given
  status: "graded" | "compile_error" | "grader_error" | "infrastructure_error" | "input_error";
  error?: string; // for grader_error, infrastructure_error and input_error (unreadable)
  retried?: string; // why the job was graded again (a host process was lost)
  compile: {
    ok: boolean;
    diagnostics: {
      message: string;
      severity?: "error" | "warning" | "info" | "hint";
      from?: { line: number; column: number }; // lines from 1, columns from 0 (UTF-16)
      to?: { line: number; column: number };
      code?: string; // what it's about, for the editor
    }[];
    stdout?: string;
    stderr?: string;
  };
  log?: string; // grader VM output, for assignment authors
  tests: {
    grader: string;
    name: string;
    status:
      | "passed"
      | "failed"
      | "timeout"
      | "grader_timeout"
      | "crashed" // the student VM crashed, exceeded its output limit or sent an invalid reply
      | "grader_error" // the grader failed in the test; detail says how and where
      | "error"; // the test couldn't run, e.g. a host process was lost
    score: number;
    maxScore: number;
    required?: true | number;
    feedback?: string; // from the grader
    detail?: string; // from the host, e.g. why the test timed out or crashed
    stdout?: string;
    stderr?: string;
    calls: number;
    studentVmMs: number; // student VM time
    gradingWallMs: number; // from opening the test until it ends
    durationMs: number;
  }[];
  score: number;
  maxScore: number; // the selected graders' points
  graders: { name: string; score: number; maxScore: number; verdict: Verdict }[];
  verdict: Verdict;
  isolation?: {
    student: "process" | "vm" | "reset" | "none";
    grader: "process" | "vm" | "reset" | "none";
  };
  studentVmMs?: number; // sum across tests
  gradingWallMs?: number; // the grading phase, after compilation
  durationMs: number; // the whole job, including compilation
}

type Verdict =
  | { kind: "passed" }
  | { kind: "failed"; reasons: string[] }
  | { kind: "error"; reasons: string[] }
  | { kind: "none" };
```

A submission that doesn't compile scores 0 of the selected graders' maximum.
Every test a grader registers is recorded, even one that couldn't run, so the
maximum doesn't depend on how far grading got.
