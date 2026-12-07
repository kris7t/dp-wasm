defmodule Sandbox do
  @moduledoc """
  Grader API. A grader script runs in its own VM; the submission runs in
  separate student VMs, one per test case. Use `call/5` and `fetch/3` to
  transfer values and enumerate any streams they return within the test, or
  `call!/5` and `fetch!/3` to fail the test unless they succeed.

      require Sandbox

      Sandbox.test "fib(10)" do
        t -> assert 55 = Sandbox.call!(t, Solution.fib(10))
      end

  All calls of a test run in one session in the test's student VM. A call's
  result is transferred according to its shape (`Sandbox.Shape`): `:value`
  parts are sent to the grader, `:handle` parts stay in the student VM and
  arrive as `Sandbox.Handle`s that later calls can take as arguments. Pids,
  references, ports and funs always stay in the student VM as handles.

  Transferred values are untrusted data. Atoms the grader VM doesn't know
  arrive as `Sandbox.UnknownAtom`s, and maps with a struct name the grader
  doesn't know as plain maps. Of the structs the grader knows, a transferred
  value can contain `MapSet`, `Range`, `Date`, `Time`, `NaiveDateTime` and
  `DateTime`, with valid fields, and those listed with `transfer_structs/1`;
  other structs fail the call with `{:unsupported_struct, name}`.
  """

  alias Sandbox.{Handle, Shape, Term, Test}

  @type reason ::
          {:raise, exception :: String.t(), message :: String.t()}
          | {:throw, String.t()}
          | {:exit, String.t()}
          | {:shape_mismatch, preview :: String.t()}
          | {:invalid_handle, pos_integer()}
          | {:unsupported_struct, module :: String.t()}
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
  the grader's compile-only files. Each `Sandbox.test` registers a test; only
  test bodies run when a submission is graded.

      for n <- [0, 1, 20] do
        expected = FibReference.fib(n)

        Sandbox.test "fib(\#{n})" do
          t -> assert ^expected = Sandbox.call!(t, Solution.fib(n))
        end
      end

  The name and the options are evaluated when the test is registered. The
  body can use the variables around it (`n` and `expected` above): their
  values are captured then, and must be plain data (no pids, references,
  ports or funs).

  `Sandbox.test` can be used at the top level of a grader script, in loops
  and other expressions there, and in macros and functions used there, e.g.
  from a compile-only file:

      defmodule FibTests do
        import ExUnit.Assertions
        require Sandbox

        def test_all(inputs) do
          for n <- inputs do
            expected = FibReference.fib(n)

            Sandbox.test "fib(\#{n})" do
              t -> assert ^expected = Sandbox.call!(t, Solution.fib(n))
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

  Each arrow clause receives the `Sandbox.Test`. A test scores only what its
  body explicitly awards:

    * A body that ends with an assertion (`assert`, `refute`, `assert_raise`
      and the like) passes, with the full score, if it completes.
    * Otherwise, the body returns `:pass` to pass with the full score,
      `{:score, score}` or `{:score, score, feedback}` for partial credit,
      and `:fail` or `{:fail, feedback}` to fail with none, with a string as
      the feedback. Scores are exact to a millionth of a point: a score is
      clamped to `0..max_score` and rounded to one, so `1 - 0.9` scores
      0.1, and passes the test if it is then `:max_score`. The verdict isn't
      inferred from the score: a test with a `:max_score` of 0 passes or
      fails as well, e.g. as a gate (see `:required`). Any other value,
      `true` and `false` included, is a grader error (see below): a test
      that returns, say, a student call's result or a comparison by mistake
      never awards credit.
    * A failed assertion scores zero, with its message as the feedback; so
      does a student stream that fails (`Sandbox.StreamError`).
    * Any other exception, throw or exit in the body is a mistake of the
      grader's: the test scores zero and is reported as a grader error, with
      where in the grader it happened. So check what the student VM returns
      with assertions: `call!/3` fails the test unless the call succeeds,
      and `assert` checks the value, binding as well:
      `assert {2, s} = Sandbox.call!(t, Solution.pop(s), return: {:value, :handle})`,
      not a bare match, which would raise `MatchError` when a submission
      returns something else.

  A body that ends with a bare `Sandbox.call` or `Sandbox.fetch` is a compile
  error: it would award the score whatever the student VM returned. Its last
  expression is resolved as the compiler would: an alias, an import, a pipe
  or a helper macro that expands to such a call is caught too, and one that
  expands to an assertion counts as an assertion. Only direct calls are
  seen: a student call's result returned through a variable isn't.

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

  Integer timeouts are still accepted as milliseconds.
  """
  defmacro test(name, opts \\ [], do: clauses) do
    unless is_list(clauses) and clauses != [] and
             Enum.all?(clauses, &match?({:->, _, [[_], _]}, &1)) do
      raise ArgumentError, "Sandbox.test expects arrow clauses with one test argument"
    end

    clauses = Enum.map(clauses, &explicit_result/1)

    # The variables of the surrounding code the body uses: their values when
    # the test is registered become arguments of the body's function. A list,
    # not a map: a macro's hygienic variable may share a name with another.
    captured = Sandbox.Plan.captured(clauses, __CALLER__)
    values = Enum.map(captured, fn {name, _, _} = var -> {name, var} end)
    callback = {:fn, [line: __CALLER__.line], clauses}

    if __CALLER__.function == nil do
      top_level_test(name, opts, values, callback)
    else
      # In a function called at the script's top level: the body is kept as
      # code, and defined in the script's module when the function runs, as
      # if the function were a macro. So the function's module may be
      # compile-only, like a macro's.
      caller = __CALLER__
      site = {caller.module, Sandbox.Plan.next_body(caller.module), caller.file, caller.line}
      definition = Sandbox.Plan.definition(caller, values, callback)

      quote do
        Sandbox.Plan.register(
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
      body = Sandbox.Plan.register(__MODULE__, name, opts, values)
      def unquote(body)(unquote(pattern)), do: unquote(callback)
    end
  end

  @doc false
  # Runs a registered test (see Sandbox.Plan). A failed assertion, or a
  # student stream that failed, fails the test like `{:fail, message}`. Any
  # other exception (or throw, or exit) is the grader's: it should check what
  # the student VM returns with assertions, so the host reports it as a
  # grader error, with where it happened in the grader.
  @spec run_test(String.t(), keyword(), (Test.t() -> term())) :: :ok
  def run_test(name, opts \\ [], fun) when is_binary(name) and is_function(fun, 1) do
    test = begin_test(name, opts)
    {outcome, feedback} = outcome(fun, test)
    end_test(test, outcome, feedback)
  end

  # How running a test ended (see `end_test/3`), and the feedback, if any.
  defp outcome(fun, test) do
    case fun.(test) do
      :pass ->
        {:pass, nil}

      :fail ->
        {:fail, nil}

      # Checked here, so that a malformed result is a grader error too.
      {:fail, feedback} when is_binary(feedback) ->
        {:fail, feedback}

      {:score, score} when is_number(score) ->
        {{:score, score}, nil}

      {:score, score, feedback} when is_number(score) and is_binary(feedback) ->
        {{:score, score}, feedback}

      other ->
        {{:grader_error, not_a_result(other)}, nil}
    end
  rescue
    error in [ExUnit.AssertionError, StreamError] ->
      {:fail, String.trim(Exception.message(error))}

    error ->
      {{:grader_error, grader_error(:error, error, __STACKTRACE__)}, nil}
  catch
    kind, reason -> {{:grader_error, grader_error(kind, reason, __STACKTRACE__)}, nil}
  end

  defp not_a_result(value) do
    "the test returned #{inspect(value, limit: 10, printable_limit: 200)}, which is not a " <>
      "result: end it with an assertion, or return :pass, :fail, {:fail, feedback}, " <>
      "{:score, score} or {:score, score, feedback}, with a number as the score and a " <>
      "string as the feedback"
  end

  # The exception, and where in the grader it happened: the frames of the
  # grader's own modules (its script and included files).
  defp grader_error(kind, reason, stacktrace) do
    {reason, stacktrace} = Exception.blame(kind, reason, stacktrace)
    modules = Sandbox.Plan.modules()

    frames =
      for {mod, _, _, _} = entry <- stacktrace, mod in modules do
        "    " <> Exception.format_stacktrace_entry(entry)
      end

    Enum.join([Exception.format_banner(kind, reason, stacktrace) | Enum.take(frames, 5)], "\n")
  end

  # Assertions return their argument's value, not a result: a test clause
  # ending with one passes if it completes. One ending with a bare student
  # call would pass whatever the student VM returned, so it's an error.
  @assertions [
    :assert,
    :refute,
    :assert_raise,
    :assert_in_delta,
    :refute_in_delta,
    :assert_receive,
    :assert_received,
    :refute_receive,
    :refute_received
  ]

  @student_calls [:call, :fetch, :call!, :fetch!]

  # The body's last expression is checked where the compiler expands it, so
  # in its environment: with the imports, aliases and requires of the body
  # before it too, not only those around `Sandbox.test` (see `ending/2`).
  defp explicit_result({:->, meta, [[arg], body]}) do
    {:->, meta, [[arg], quote(do: Sandbox.__result__(unquote(body)))]}
  end

  @doc false
  defmacro __result__(expr) do
    case ending(expr, __CALLER__) do
      {:student_call, _expanded} ->
        raise ArgumentError,
              "a test ending with #{Macro.to_string(expr)} would award its score " <>
                "whatever the student VM returns: assert on the result instead, e.g. " <>
                "assert 55 = Sandbox.call!(t, Solution.fib(10))"

      {:assertion, expanded} ->
        quote do
          unquote(expanded)
          :pass
        end

      {kind, expanded} when kind in [:block, :other] ->
        expanded
    end
  end

  # What an expression ends with, in the environment where it ends: it is
  # resolved as the compiler would (aliases, imports), and macros such as `|>`
  # or a helper's are expanded one level at a time until it is an assertion
  # or a student call, or nothing expands any more. Only direct calls are
  # seen: a student call's result returned through a variable isn't. Returns
  # what it is, and the expression as far as it expanded, to compile instead:
  # expanded again, a macro would run twice, e.g. counting its uses twice.
  #
  # A block, such as a test's body or a helper's expansion, ends where its
  # last expression does, but in the environment its expressions before make,
  # e.g. with what they import: so that is checked once the compiler gets to
  # it, wrapped in `__result__/1` again.
  defp ending({:__block__, meta, [_ | _] = exprs}, _env) do
    {exprs, [last]} = Enum.split(exprs, -1)
    {:block, {:__block__, meta, exprs ++ [quote(do: Sandbox.__result__(unquote(last)))]}}
  end

  defp ending(expr, env) do
    cond do
      calls?(expr, env, Sandbox, @student_calls) ->
        {:student_call, expr}

      calls?(expr, env, ExUnit.Assertions, @assertions) ->
        {:assertion, expr}

      true ->
        case Macro.expand_once(expr, env) do
          ^expr -> {:other, expr}
          expanded -> ending(expanded, env)
        end
    end
  end

  # Whether `expr` calls one of `names` in `module`, by any name it has in `env`.
  defp calls?({{:., _, [alias, name]}, _, args}, env, module, names)
       when is_atom(name) and is_list(args),
       do: name in names and Macro.expand(alias, env) == module

  defp calls?({name, meta, args}, env, module, names) when is_atom(name) and is_list(args) do
    name in names and module in imported_from(name, length(args), meta, env)
  end

  defp calls?(_, _, _, _), do: false

  # The modules a local call may be imported from: in code a macro quoted,
  # those imported where it was quoted, as the compiler resolves it.
  defp imported_from(name, arity, meta, env) do
    case {Keyword.fetch(meta, :imports), Keyword.has_key?(meta, :context)} do
      {{:ok, imports}, true} -> for {^arity, module} <- imports, do: module
      _ -> for {_, module} <- Macro.Env.lookup_import(env, {name, arity}), do: module
    end
  end

  @doc false
  @spec begin_test(String.t(), keyword()) :: Test.t()
  def begin_test(name, opts \\ []) do
    max_score = Keyword.get(opts, :max_score, 1)

    request =
      %{type: "beginTest", name: name, max_score: max_score}
      |> put_present(:required, Keyword.get(opts, :required))
      |> put_present(:timeout_ms, Keyword.get(opts, :timeout))
      |> put_present(:grader_timeout_ms, Keyword.get(opts, :grader_timeout))

    case host_request(request) do
      %{"ok" => true, "test_id" => id} -> %Test{id: id, name: name, max_score: max_score}
      %{"error" => error} -> raise ArgumentError, "begin_test failed: #{error}"
    end
  end

  @doc """
  Calls `Module.function(args...)` in the test's student VM:

      assert {:ok, 55} = Sandbox.call(t, Solution.fib(10))
      assert {:ok, s} = Sandbox.call(t, Solution.push(s, 1), return: :handle)

  The call is written as a remote call, but it isn't made in the grader: the
  module, the function and the arguments are evaluated here, and the call is
  made in the student VM. It expands to `call/5` (`Sandbox.call(t, Solution,
  :fib, [10])`), which also takes a computed function name; see it for the
  arguments, options and result.
  """
  defmacro call(test, call, opts \\ []) do
    case call do
      {{:., _, [mod, fun]}, _, args} when is_atom(fun) and is_list(args) ->
        quote do
          Sandbox.call(unquote(test), unquote(mod), unquote(fun), unquote(args), unquote(opts))
        end

      _ ->
        raise ArgumentError,
              "Sandbox.call/2 expects a remote call such as Solution.fib(10), got: " <>
                "#{Macro.to_string(call)} (use Sandbox.call/4 for a computed function)"
    end
  end

  @doc """
  Calls `mod.fun(args...)` in the test's student VM.

  Arguments are sent as Erlang terms. Besides data, they may contain
  `Sandbox.Handle`s of the same test. Funs are rejected (`ArgumentError`):
  one would run grader code in the student VM, and its code and captured
  variables would be the submission's to read.

  ## Options

    * `:return` - the shape of the result (`Sandbox.Shape`); defaults to `:value`.
      Use `{:stream, element_shape}` for a lazy stream. Enumerating it starts a
      traversal of the student enumerable and transfers each element on demand.
      Errors during enumeration raise `Sandbox.StreamError`.

  After `:timeout`, `:crashed`, `:output_limit` or `:protocol_error` (a reply
  over the size or transfer limits, or one that isn't a reply to the call,
  which only a submission that tampers with the student VM sends) the
  student VM is gone, and every later call in the same
  test fails the same way. The test then fails, whatever its body returns.
  """
  @spec call(Test.t(), module(), atom(), list(), keyword()) :: result()
  def call(%Test{} = test, mod, fun, args, opts \\ [])
      when is_atom(mod) and is_atom(fun) and is_list(args) do
    opts = Keyword.validate!(opts, return: :value)
    shape = Shape.validate!(opts[:return])
    Term.check_args!(args, test.id)
    request(test, {:call, mod, fun, args, shape}, shape)
  end

  @doc "Transfers (part of) a kept value, without running student code."
  @spec fetch(Test.t(), Handle.t(), Shape.t()) :: result()
  def fetch(%Test{} = test, %Handle{} = handle, shape \\ :value) do
    Term.check_args!(handle, test.id)
    shape = Shape.validate!(shape)
    request(test, {:fetch, handle.id, shape}, shape)
  end

  @doc """
  Lets transferred values contain the structs of `modules`: call it at the
  top level of a grader script, with modules from its included files (or the
  script itself), e.g. `Sandbox.transfer_structs([Point])`.

  A struct is restored only with exactly its keys, but its fields are the
  submission's: the grader VM runs the struct's protocol implementations,
  such as `Inspect` when an assertion fails, on whatever they hold. List only
  structs whose implementations handle any data in their fields.
  """
  @spec transfer_structs([module()]) :: :ok
  def transfer_structs(modules), do: Sandbox.Plan.transfer_structs(modules)

  @doc """
  Like `call/2`, but returns the result's value, and fails the test (as a
  failed assertion) unless the call succeeded:

      count = Sandbox.call!(t, Solution.increment(pid))

  is `assert {:ok, count} = Sandbox.call(t, Solution.increment(pid))`, with
  feedback that says what the call did instead, e.g. "Solution.fib(-1)
  raised ArgumentError: negative". Like a bare `call`, a test can't end with
  it: assert on its value.
  """
  defmacro call!(test, call, opts \\ []) do
    case call do
      {{:., _, [mod, fun]}, _, args} when is_atom(fun) and is_list(args) ->
        quote do
          Sandbox.call!(unquote(test), unquote(mod), unquote(fun), unquote(args), unquote(opts))
        end

      _ ->
        raise ArgumentError,
              "Sandbox.call!/2 expects a remote call such as Solution.fib(10), got: " <>
                "#{Macro.to_string(call)} (use Sandbox.call!/4 for a computed function)"
    end
  end

  @doc "Like `call/5`, but returns the result's value, or fails the test (see `call!/3`)."
  @spec call!(Test.t(), module(), atom(), list(), keyword()) :: term()
  def call!(%Test{} = test, mod, fun, args, opts \\ []) do
    case call(test, mod, fun, args, opts) do
      {:ok, value} -> value
      {:error, reason} -> fail!(describe_call(mod, fun, args), reason)
    end
  end

  @doc "Like `fetch/3`, but returns the value, or fails the test (see `call!/3`)."
  @spec fetch!(Test.t(), Handle.t(), Shape.t()) :: term()
  def fetch!(%Test{} = test, %Handle{} = handle, shape \\ :value) do
    case fetch(test, handle, shape) do
      {:ok, value} -> value
      {:error, reason} -> fail!("fetching #{inspect(handle)}", reason)
    end
  end

  defp describe_call(mod, fun, args) do
    args = Enum.map_join(args, ", ", &inspect(&1, limit: 10, printable_limit: 100))
    "#{inspect(mod)}.#{fun}(#{args})"
  end

  defp fail!(what, reason) do
    raise ExUnit.AssertionError, message: "#{what} #{describe_error(reason)}"
  end

  defp describe_error({:raise, exception, ""}), do: "raised #{exception}"
  defp describe_error({:raise, exception, message}), do: "raised #{exception}: #{message}"
  defp describe_error({:throw, value}), do: "threw #{value}"
  defp describe_error({:exit, reason}), do: "exited: #{reason}"

  defp describe_error({:shape_mismatch, preview}),
    do: "returned #{preview}, which doesn't have the shape the test expects"

  defp describe_error({:unsupported_struct, name}),
    do: "returned a #{name} struct, which can't be transferred"

  defp describe_error(:timeout), do: "ran out of time"
  defp describe_error(:crashed), do: "crashed the student VM"
  defp describe_error(:output_limit), do: "printed too much output"
  defp describe_error(reason), do: "failed: #{inspect(reason)}"

  @doc false
  # A stream the student VM returned where the shape is `{:stream, element}`:
  # its items are transferred with the `element` shape.
  def remote_stream(%Test{} = test, source, element) do
    Stream.resource(
      fn -> stream_result!(test, {:stream_open, source}, :stream_cursor) end,
      fn cursor ->
        case stream_result!(test, {:stream_next, cursor}, {:stream_item, element}) do
          [item] -> {[item], cursor}
          [] -> {:halt, nil}
        end
      end,
      fn
        nil -> :ok
        cursor -> stream_result!(test, {:stream_close, cursor}, :stream_closed)
      end
    )
  end

  defp stream_result!(test, operation, expected) do
    case request(test, operation, expected) do
      {:ok, result} -> result
      {:error, reason} -> raise StreamError, reason: reason
    end
  end

  # Sends a request to the student VM, and decodes its reply as `expected`
  # (see `Sandbox.Term.decode/3`).
  defp request(%Test{id: id} = test, request, expected) do
    payload = request |> :erlang.term_to_binary() |> Base.encode64()

    case host_request(%{type: "call", test_id: id, payload: payload}) do
      %{"outcome" => "ok", "payload" => payload} ->
        decode_result(payload, test, expected)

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

  defp decode_result(payload, test, expected) do
    case Term.decode(Base.decode64!(payload), test, expected) do
      {:ok, result} ->
        result

      {:error, {:unsupported_struct, _}} = error ->
        error

      {:rejected, detail} ->
        # A reply over the limits, or from a forged student-side stub: like an
        # invalid reply the host detects, it ends the student VM, and fails
        # the test.
        host_request(%{type: "rejectReply", test_id: test.id, detail: detail})
        {:error, :protocol_error}
    end
  end

  @doc false
  # Ends a test case: passed, failed, with a score (clamped by the host to
  # `[0, max_score]`, a pass if it reaches the maximum), or with an error of
  # the grader's.
  @spec end_test(
          Test.t(),
          :pass | :fail | {:score, number()} | {:grader_error, String.t()},
          String.t() | nil
        ) :: :ok
  def end_test(%Test{id: id}, outcome, feedback \\ nil)
      when is_binary(feedback) or feedback == nil do
    request =
      %{type: "endTest", test_id: id, outcome: encode_outcome(outcome)}
      |> put_present(:feedback, feedback)

    case host_request(request) do
      %{"ok" => true} -> :ok
      %{"error" => error} -> raise ArgumentError, "end_test failed: #{error}"
    end
  end

  defp encode_outcome(:pass), do: %{kind: "pass"}
  defp encode_outcome(:fail), do: %{kind: "fail"}
  defp encode_outcome({:score, score}) when is_number(score), do: %{kind: "score", score: score}

  defp encode_outcome({:grader_error, error}) when is_binary(error),
    do: %{kind: "grader_error", error: error}

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  defp host_request(message) do
    if Sandbox.Plan.compiling?() do
      raise ArgumentError,
            "a grader script's top level runs when the grader is compiled, without a " <>
              "submission; use Sandbox.test to define tests, and call the student VM " <>
              "in their bodies"
    end

    id = System.unique_integer([:positive])
    Popcorn.JS.send(Map.merge(message, %{id: id, reply_to: self()}))

    # The host always replies; if it doesn't, the job deadline kills this VM.
    receive do
      {:wasm, %{"id" => ^id} = reply} -> reply
      %{"id" => ^id} = reply -> reply
    end
  end
end
