defmodule Grader do
  @moduledoc """
  Grader API. A grader script runs in its own VM; the submission runs in
  separate student VMs, one per test case. Use `student_call/2` and
  `student_fetch/2` to transfer values and enumerate streams within the test,
  or `student_call!/2` and `student_fetch!/2` to fail the test unless they succeed.

      use Grader

      test "fib(10)" do
        assert 55 = student_call!(Solution.fib(10))
      end

  All calls of a test run in one session in the test's student VM. A call's
  result is transferred according to its shape (`Grader.Shape`): `:value`
  parts are sent to the grader, `:handle` parts stay in the student VM and
  arrive as `Grader.Handle`s that later calls can take as arguments. Pids,
  references, ports and funs always stay in the student VM as handles.

  Transferred values are untrusted data. Atoms the grader VM doesn't know
  arrive as `Grader.UnknownAtom`s, and maps with a struct name the grader
  doesn't know as plain maps. Of the structs the grader knows, a transferred
  value can contain `MapSet`, `Range`, `Date`, `Time`, `NaiveDateTime` and
  `DateTime`, with valid fields, and those listed with `transfer_structs/1`;
  other structs of known modules cause a terminal `:protocol_error`.
  """

  alias DpPopcorn.GraderContext
  alias Grader.{Handle, Shape, Term}

  @doc "Imports the test DSL, student operations and grading assertions."
  defmacro __using__([]) do
    quote do
      import Grader,
        only: [
          test: 2,
          test: 3,
          student_call: 1,
          student_call: 2,
          student_call: 3,
          student_call: 4,
          student_call!: 1,
          student_call!: 2,
          student_call!: 3,
          student_call!: 4,
          student_fetch: 1,
          student_fetch: 2,
          student_fetch!: 1,
          student_fetch!: 2,
          finish_test: 1,
          transfer_structs: 1
        ]

      import Grader.Assertions
    end
  end

  @type reason ::
          {:raise, exception :: String.t(), message :: String.t()}
          | {:throw, String.t()}
          | {:exit, String.t()}
          | {:shape_mismatch, preview :: String.t()}
          | {:invalid_handle, pos_integer()}
          | :session_lost
          | :timeout
          | :crashed
          | :output_limit
          | :protocol_error

  @type result :: {:ok, term()} | {:error, reason()}

  defmodule StreamError do
    @moduledoc "An error raised while enumerating a student stream."
    defexception [:reason]

    @impl true
    def message(%{reason: reason}), do: "student stream failed: #{inspect(reason)}"
  end

  @doc """
  Defines a test case, run in a fresh student VM for each submission.

  A grader script is compiled once per assignment, and its top level runs
  then: it decides which tests there are, e.g. with a reference solution from
  the grader's compile-only files. Each `Grader.test` registers a test; only
  test bodies run when a submission is graded.

      for n <- [0, 1, 20] do
        expected = FibReference.fib(n)

        test "fib(\#{n})" do
          assert ^expected = student_call!(Solution.fib(n))
        end
      end

  The name and the options are evaluated when the test is registered. The
  body can use the variables around it (`n` and `expected` above): their
  values are captured then, and must be plain data (no pids, references,
  ports or funs).

  `Grader.test` can be used at the top level of a grader script, in loops
  and other expressions there, and in macros and functions used there, e.g.
  from a compile-only file:

      defmodule FibTests do
        use Grader

        def test_all(inputs) do
          for n <- inputs do
            expected = FibReference.fib(n)

            test "fib(\#{n})" do
              assert ^expected = student_call!(Solution.fib(n))
            end
          end
        end
      end

      # In the grader script:
      FibTests.test_all([0, 1, 20])

  A test body in a function is compiled into the grader script, as if the
  function were a macro: it can use the function's variables, aliases,
  imports and module attributes, but not the functions of its module, which
  run only while the grader is compiled: calling one as a local function is
  a compile error, rather than a call to whatever the grader script's
  module has of that name. Such a function registers tests only when called
  at the top level of a grader script.

  A test passes with the full score if its body completes. The value of
  the last expression is ignored. Use assertions to check student results
  and `finish_test/1` or the verdict helpers in `Grader.Assertions` to
  finish with an explicit verdict.

    * `pass/0` finishes with full credit, `fail/0` or `fail/1`
      with zero, and `score/1` or `score/2` with partial credit.
      Scores are clamped to `0..max_score` and rounded to a millionth of
      a point, so `1 - 0.9` scores 0.1, and passes the test if it is then
      `:max_score`. A test with a `:max_score` of 0 can pass or fail,
      e.g. as a gate (see `:required`).
    * A failed assertion or a failing student stream (`Grader.StreamError`)
      scores zero by default. Import `Grader.Assertions` for assertions
      accepting a verdict as their failure action.
    * Any other exception, throw or exit in the body is a mistake of the
      grader's: the test scores zero and is reported as a grader error, with
      where in the grader it happened. So check what the student VM returns
      with assertions: `student_call!/2` fails the test unless the call
      succeeds, and `assert` checks the value, binding as well:
      `assert {2, s} = student_call!(Solution.pop(s), return: {:value, :handle})`.
      A bare match would raise `MatchError` when a submission returns
      something else.

  ## Options

    * `:max_score` - from 0 to 1000000, with at most 6 decimal places;
      defaults to 1.
    * `:required` - what the test must achieve for its grader to pass (the
      grader's verdict in the report, besides its score): `true` to pass,
      or a score above 0 and at most `:max_score`, with at most 6 decimal
      places, which partial credit can reach.
    * `:timeout` - cumulative time for student VM requests in the test, such as
      `"500ms"` or `"2s"`. It can only lower the assignment's budget.
    * `:grader_timeout` - overrides the wall-clock budget for this test, such as
      `"10s"`. On expiry the coordinator stops the grader VM.
    * `:feedback` - fallback feedback for a failed or incomplete test; `nil`
      suppresses the default diagnostic. Explicit feedback in a verdict
      or a grading assertion takes precedence.

  Integer timeouts are still accepted as milliseconds.
  """
  defmacro test(name, opts \\ [], do: body) do
    if match?([{:->, _, _} | _], body) do
      raise ArgumentError, "Grader.test expects a plain do block"
    end

    # The variables of the surrounding code the body uses: their values when
    # the test is registered become arguments of the body's function. A list,
    # not a map: a macro's hygienic variable may share a name with another.
    captured = Grader.Plan.captured(body, __CALLER__)
    values = Enum.map(captured, fn {name, _, _} = var -> {name, var} end)
    callback = quote do: fn -> unquote(body) end

    if __CALLER__.function == nil do
      top_level_test(name, opts, values, callback)
    else
      # In a function called at the script's top level: the body is kept as
      # code, and defined in the script's module when the function runs, as
      # if the function were a macro. So the function's module may be
      # compile-only, like a macro's.
      caller = __CALLER__
      site = {caller.module, Grader.Plan.next_body(caller.module), caller.file, caller.line}
      definition = Grader.Plan.definition(caller, values, callback)

      quote do
        Grader.Plan.register(
          unquote(Macro.escape(site)),
          unquote(Macro.escape(definition)),
          unquote(name),
          unquote(opts),
          unquote(values)
        )
      end
    end
  end

  defp top_level_test(name, opts, values, callback) do
    callback = Macro.escape(callback, unquote: true)
    pattern = Macro.escape(values)

    # Runs as the script's top level runs (once, when the grader is compiled):
    # registers the test, and defines its body as a function of the captured
    # values. `unquote` here are unquote fragments, evaluated then too.
    quote bind_quoted: [
            name: name,
            opts: opts,
            values: values,
            pattern: pattern,
            callback: callback
          ] do
      body = Grader.Plan.register(__MODULE__, name, opts, values)
      def unquote(body)(unquote(pattern)), do: unquote(callback)
    end
  end

  @doc false
  # Runs a registered test (see Grader.Plan). A failed assertion or student
  # stream supplies a diagnostic and fails the test by default. Any
  # other exception (or throw, or exit) is the grader's: it should check what
  # the student VM returns with assertions, so the host reports it as a
  # grader error, with where it happened in the grader.
  @spec run_test(non_neg_integer(), (-> term()), String.t() | nil | :default) :: :ok
  def run_test(index, fun, feedback) when is_function(fun, 0) do
    {run, _owner} = GraderContext.current!()
    GraderContext.set_feedback(feedback)
    begin_test(run, index)
    GraderContext.report(outcome(fun, GraderContext.token!()))
  end

  @doc """
  Finishes the current test immediately with `:pass`, `:fail`,
  `{:fail, feedback}`, `{:score, score}` or `{:score, score, feedback}`.
  A process belonging to the test can finish it as well. Use
  `{:fail, nil}` or `{:score, score, nil}` to suppress feedback. When
  called in a failed assertion's action, a bare failure or score uses
  that assertion's diagnostic in the absence of fallback feedback.
  """
  def finish_test(verdict), do: finish(verdict, GraderContext.assertion_diagnostic())

  defp finish(verdict, diagnostic) do
    case verdict_result(verdict, diagnostic) do
      {:ok, result} ->
        GraderContext.finish(result)

      :error ->
        raise ArgumentError,
              "invalid test verdict: #{inspect(verdict, limit: 10, printable_limit: 200)}"
    end
  end

  defp verdict_result(:pass, _diagnostic), do: {:ok, {:pass, nil, failure_feedback(nil)}}
  defp verdict_result(:fail, diagnostic), do: {:ok, {:fail, nil, failure_feedback(diagnostic)}}

  defp verdict_result({:fail, feedback}, _diagnostic)
       when is_binary(feedback) or is_nil(feedback),
       do: {:ok, {:fail, feedback, nil}}

  defp verdict_result({:score, score}, diagnostic) when is_number(score),
    do: {:ok, {{:score, score}, nil, failure_feedback(diagnostic)}}

  defp verdict_result({:score, score, feedback}, _diagnostic)
       when is_number(score) and (is_binary(feedback) or is_nil(feedback)),
       do: {:ok, {{:score, score}, feedback, nil}}

  defp verdict_result(_, _), do: :error

  defp failure_feedback(diagnostic) do
    case GraderContext.fallback_feedback() do
      :default -> diagnostic && diagnostic.()
      feedback -> feedback
    end
  end

  # How running a test ended (see `end_test/2`), and the feedback, if any.
  defp outcome(fun, token) do
    fun.()
    {:pass, nil, failure_feedback(nil)}
  rescue
    error in [ExUnit.AssertionError, StreamError] ->
      {:fail, nil, failure_feedback(fn -> String.trim(Exception.message(error)) end)}

    error ->
      {{:grader_error, grader_error(:error, error, __STACKTRACE__)}, nil, nil}
  catch
    :throw, {GraderContext, ^token, result} -> result
    kind, reason -> {{:grader_error, grader_error(kind, reason, __STACKTRACE__)}, nil, nil}
  end

  # The exception, and where in the grader it happened: the frames of the
  # grader's own modules (its script and included files).
  defp grader_error(kind, reason, stacktrace) do
    {reason, stacktrace} = Exception.blame(kind, reason, stacktrace)
    modules = Grader.Plan.modules()

    frames =
      for {mod, _, _, _} = entry <- stacktrace, mod in modules do
        "    " <> Exception.format_stacktrace_entry(entry)
      end

    Enum.join([Exception.format_banner(kind, reason, stacktrace) | Enum.take(frames, 5)], "\n")
  end

  defp begin_test(run, index) do
    case host_request(run, %{type: "beginTest", index: index}) do
      %{"ok" => true} -> :ok
      %{"error" => error} -> raise ArgumentError, "begin_test failed: #{error}"
    end
  end

  @doc """
  Calls `Module.function(args...)` in the test's student VM:

      assert {:ok, 55} = Grader.student_call(Solution.fib(10))
      assert {:ok, s} = Grader.student_call(Solution.push(s, 1), return: :handle)

  The call is written as a remote call, but it isn't made in the grader: the
  module, the function and the arguments are evaluated here, and the call is
  made in the student VM. It expands to `student_call/4` (`Grader.student_call(Solution,
  :fib, [10])`), which also takes a computed function name; see it for the
  arguments, options and result.
  """
  defmacro student_call(call, opts \\ []) do
    case call do
      {{:., _, [mod, fun]}, _, args} when is_atom(fun) and is_list(args) ->
        quote do
          Grader.student_call(unquote(mod), unquote(fun), unquote(args), unquote(opts))
        end

      _ ->
        raise ArgumentError,
              "Grader.student_call expects a remote call such as Solution.fib(10), got: " <>
                "#{Macro.to_string(call)} (use Grader.student_call/3 for a computed function)"
    end
  end

  @doc """
  Calls `mod.fun(args...)` in the test's student VM.

  Arguments are sent as Erlang terms. Besides data, they may contain
  `Grader.Handle`s of the same test. Funs are rejected (`ArgumentError`):
  one would run grader code in the student VM, and its code and captured
  variables would be the submission's to read.

  ## Options

    * `:return` - the shape of the result (`Grader.Shape`); defaults to `:value`.
      Use `{:stream, element_shape}` for a lazy stream. Enumerating it starts a
      traversal of the student enumerable and transfers each element on demand.
      Errors during enumeration raise `Grader.StreamError`.

  After `:timeout`, `:crashed`, `:output_limit` or `:protocol_error` (an
  unsupported, oversized or malformed reply), the student VM is gone, and
  every later call in the same
  test fails the same way. The recorded VM failure takes precedence over
  any verdict the test awards.
  """
  @spec student_call(module(), atom(), list(), keyword()) :: result()
  def student_call(mod, fun, args, opts \\ [])
      when is_atom(mod) and is_atom(fun) and is_list(args) do
    {run, owner} = GraderContext.current!()
    opts = Keyword.validate!(opts, return: :value)
    shape = Shape.validate!(opts[:return])
    Term.check_args!(args, owner)
    Term.check_args!(shape, owner)
    request(run, owner, {:call, mod, fun, args, shape}, shape)
  end

  @doc "Transfers (part of) a kept value, without running student code."
  @spec student_fetch(Handle.t(), Shape.t()) :: result()
  def student_fetch(%Handle{} = handle, shape \\ :value) do
    {run, owner} = GraderContext.current!()
    Term.check_args!(handle, owner)
    shape = Shape.validate!(shape)
    Term.check_args!(shape, owner)
    request(run, owner, {:fetch, handle.id, shape}, shape)
  end

  @doc """
  Lets transferred values contain the structs of `modules`: call it at the
  top level of a grader script, with modules from its included files (or the
  script itself), e.g. `Grader.transfer_structs([Point])`.

  A struct is restored only with exactly its keys, but its fields are the
  submission's: the grader VM runs the struct's protocol implementations,
  such as `Inspect` when an assertion fails, on whatever they hold. List only
  structs whose implementations handle any data in their fields.
  """
  @spec transfer_structs([module()]) :: :ok
  def transfer_structs(modules), do: Grader.Plan.transfer_structs(modules)

  @doc """
  Like `student_call/2`, but returns the result's value, and finishes the test with
  zero credit unless the call succeeded, including from a child process
  belonging to the test:

      count = Grader.student_call!(Solution.increment(pid))

  checks successful execution and binds the returned value. The default
  diagnostic says what the call did instead, e.g. "Solution.fib(-1)
  raised ArgumentError: negative". The test's fallback feedback takes
  precedence if specified. Assert on its value when the test needs to
  check the answer as well as successful execution. Use `student_call/2` to
  handle an unsuccessful call yourself.
  """
  defmacro student_call!(call, opts \\ []) do
    case call do
      {{:., _, [mod, fun]}, _, args} when is_atom(fun) and is_list(args) ->
        quote do
          Grader.student_call!(unquote(mod), unquote(fun), unquote(args), unquote(opts))
        end

      _ ->
        raise ArgumentError,
              "Grader.student_call! expects a remote call such as Solution.fib(10), got: " <>
                "#{Macro.to_string(call)} (use Grader.student_call!/3 for a computed function)"
    end
  end

  @doc "Like `student_call/4`, but returns the result's value, or fails the test (see `student_call!/2`)."
  @spec student_call!(module(), atom(), list(), keyword()) :: term()
  def student_call!(mod, fun, args, opts \\ []) do
    case student_call(mod, fun, args, opts) do
      {:ok, value} -> value
      {:error, reason} -> fail_request(fn -> describe_call(mod, fun, args) end, reason)
    end
  end

  @doc "Like `student_fetch/2`, but returns the value, or fails the test (see `student_call!/2`)."
  @spec student_fetch!(Handle.t(), Shape.t()) :: term()
  def student_fetch!(%Handle{} = handle, shape \\ :value) do
    case student_fetch(handle, shape) do
      {:ok, value} -> value
      {:error, reason} -> fail_request(fn -> "fetching #{inspect(handle)}" end, reason)
    end
  end

  defp describe_call(mod, fun, args) do
    args = Enum.map_join(args, ", ", &inspect(&1, limit: 10, printable_limit: 100))
    "#{inspect(mod)}.#{fun}(#{args})"
  end

  defp fail_request(what, reason) do
    finish(:fail, fn -> String.trim("#{what.()} #{describe_error(reason)}") end)
  end

  defp describe_error({:raise, exception, ""}), do: "raised #{exception}"
  defp describe_error({:raise, exception, message}), do: "raised #{exception}: #{message}"
  defp describe_error({:throw, value}), do: "threw #{value}"
  defp describe_error({:exit, reason}), do: "exited: #{reason}"

  defp describe_error({:shape_mismatch, preview}),
    do: "returned #{preview}, which doesn't have the shape the test expects"

  defp describe_error(:timeout), do: "ran out of time"
  defp describe_error(:crashed), do: "crashed the student VM"
  defp describe_error(:output_limit), do: "printed too much output"
  defp describe_error(reason), do: "failed: #{inspect(reason)}"

  @doc false
  # A stream the student VM returned where the shape is `{:stream, element}`:
  # its items are transferred with the `element` shape.
  def remote_stream(owner, source, element) do
    Stream.resource(
      fn -> stream_result!(owner, {:stream_open, source}, :stream_cursor) end,
      fn cursor ->
        case stream_result!(owner, {:stream_next, cursor}, {:stream_item, element}) do
          [item] -> {[item], cursor}
          [] -> {:halt, nil}
        end
      end,
      fn
        nil -> :ok
        cursor -> stream_result!(owner, {:stream_close, cursor}, :stream_closed)
      end
    )
  end

  defp stream_result!(owner, operation, expected) do
    {run, current_owner} = GraderContext.current!()
    if owner != current_owner, do: raise(ArgumentError, "student stream belongs to another test")

    case request(run, owner, operation, expected) do
      {:ok, result} -> result
      {:error, reason} -> raise StreamError, reason: reason
    end
  end

  # Sends a request to the student VM, and decodes its reply as `expected`
  # (see `Grader.Term.decode/3`).
  defp request(run, owner, request, expected) do
    payload = request |> :erlang.term_to_binary() |> Base.encode64()

    case host_request(run, %{type: "call", payload: payload}) do
      %{"outcome" => "ok", "payload" => payload} ->
        decode_result(payload, run, owner, expected)

      %{"outcome" => "timeout"} ->
        {:error, :timeout}

      %{"outcome" => "crashed"} ->
        {:error, :crashed}

      %{"outcome" => "output_limit"} ->
        {:error, :output_limit}

      %{"outcome" => "protocol_error"} ->
        {:error, :protocol_error}

      %{"error" => error} ->
        raise ArgumentError, "call failed: #{error}"
    end
  end

  defp decode_result(payload, run, owner, expected) do
    case Term.decode(Base.decode64!(payload), owner, expected) do
      {:ok, result} ->
        result

      {:rejected, detail} ->
        # A rejected reply ends the student VM and fails the test.
        host_request(run, %{type: "rejectReply", detail: detail})
        {:error, :protocol_error}
    end
  end

  # Ends a test case: passed, failed, with a score (clamped by the host to
  # `[0, max_score]`, a pass if it reaches the maximum), or with an error of
  # the grader's.
  @doc false
  def end_test(run, {outcome, feedback, failure_feedback}) do
    request =
      %{type: "endTest", outcome: encode_outcome(outcome)}
      |> put_present(:feedback, feedback)
      |> put_present(:failure_feedback, failure_feedback)

    case host_request(run, request) do
      %{"ok" => true} -> :ok
      %{"error" => error} -> raise ArgumentError, "end_test failed: #{error}"
    end
  end

  defp encode_outcome(:pass), do: %{kind: "pass"}
  defp encode_outcome(:fail), do: %{kind: "fail"}

  # Arbitrarily large integers can arrive in the JS adapter as BigInts.
  # Bound them by the largest allowed test maximum before crossing the
  # bridge. The coordinator applies the test's own maximum and rounding.
  defp encode_outcome({:score, score}) when is_number(score),
    do: %{kind: "score", score: min(max(score, 0), 1_000_000)}

  defp encode_outcome({:grader_error, error}) when is_binary(error),
    do: %{kind: "grader_error", error: error}

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  defp host_request(run, message) do
    id = System.unique_integer([:positive])
    Popcorn.JS.send(Map.merge(message, %{id: id, run: run, reply_to: self()}))

    # The host always replies; if it doesn't, the job deadline kills this VM.
    receive do
      {:wasm, %{"id" => ^id} = reply} -> reply
      %{"id" => ^id} = reply -> reply
    end
  end
end
