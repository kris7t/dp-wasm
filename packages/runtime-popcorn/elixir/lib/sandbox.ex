defmodule Sandbox do
  @moduledoc """
  Grader API. A grader script runs in its own VM; the submission runs in
  separate student VMs, one per test case, and is reached only through
  `call/5`, `next/4` and `fetch/3`.

      Sandbox.test "fib(10)", fn t ->
        assert {:ok, 55, _output} = Sandbox.call(t, Solution, :fib, [10])
      end

  All calls of a test run in one session in the test's student VM. A call's
  result is transferred according to its shape (`Sandbox.Shape`): `:value`
  parts are sent to the grader, `:handle` parts stay in the student VM and
  arrive as `Sandbox.Handle`s that later calls can take as arguments. Pids,
  references, ports and funs always stay in the student VM as handles.

  Transferred values are untrusted data. Atoms the grader VM doesn't know
  arrive as `Sandbox.UnknownAtom`s.
  """

  alias Sandbox.{Handle, Shape, Term, Test}

  @type reason ::
          {:raise, exception :: String.t(), message :: String.t()}
          | {:throw, String.t()}
          | {:exit, String.t()}
          | {:shape_mismatch, preview :: String.t()}
          | {:invalid_handle, pos_integer()}
          | {:not_a_cursor, pos_integer()}
          | :session_lost
          | :timeout
          | :crashed
          | :output_limit
          | :protocol_error

  @type result :: {:ok, term(), output :: String.t()} | {:error, reason(), output :: String.t()}

  @doc """
  Runs one test case in a fresh student VM.

  `fun` receives the `Sandbox.Test`. It scores zero if it returns `:fail`,
  `false` or `{:fail, feedback}`, or raises (for example, a failed
  `ExUnit.Assertions.assert/1`; the message becomes the feedback). It returns
  `{:score, score}` or `{:score, score, feedback}` for partial credit. Any
  other result, such as the value of a successful `assert`, is the full score.

  ## Options

    * `:max_score` - defaults to 1.
    * `:timeout` - milliseconds for the whole test, all calls included; can
      only lower the assignment's test timeout.
  """
  @spec test(String.t(), keyword(), (Test.t() -> term())) :: :ok
  def test(name, opts \\ [], fun) when is_binary(name) and is_function(fun, 1) do
    test = begin_test(name, opts)

    {score, feedback} =
      try do
        score(fun.(test), test.max_score)
      rescue
        error -> {0, Exception.message(error)}
      catch
        kind, reason -> {0, Exception.format_banner(kind, reason)}
      end

    end_test(test, score, feedback)
  end

  defp score(result, _max) when result in [:fail, false], do: {0, nil}
  defp score({:fail, feedback}, _max), do: {0, feedback}
  defp score({:score, score}, _max) when is_number(score), do: {score, nil}
  defp score({:score, score, feedback}, _max) when is_number(score), do: {score, feedback}
  defp score(_other, max), do: {max, nil}

  @doc "Opens a test case. Prefer `test/3`, which also ends it."
  @spec begin_test(String.t(), keyword()) :: Test.t()
  def begin_test(name, opts \\ []) do
    max_score = Keyword.get(opts, :max_score, 1)

    request =
      %{type: "beginTest", name: name, max_score: max_score}
      |> put_present(:timeout_ms, Keyword.get(opts, :timeout))

    case host_request(request) do
      %{"ok" => true, "test_id" => id} -> %Test{id: id, name: name, max_score: max_score}
      %{"error" => error} -> raise ArgumentError, "begin_test failed: #{error}"
    end
  end

  @doc """
  Calls `mod.fun(args...)` in the test's student VM.

  Arguments are sent as Erlang terms. Besides data, they may contain
  `Sandbox.Handle`s of the same test, and funs defined in the grader script
  (closures over `:erl_eval`, which exists in both VMs).

  ## Options

    * `:return` - the shape of the result (`Sandbox.Shape`); defaults to `:value`.
    * `:results` - `:one` (default); `{:all, limit}` to take up to `limit`
      elements of an enumerable result, each shaped by `:return`; or `:lazy`
      for a handle to a cursor over an enumerable result (see `next/4`).

  `output` is what the session printed since the previous call. After
  `:timeout`, `:crashed`, `:output_limit` or `:protocol_error` the student VM
  is gone, and every later call in the same test fails the same way.
  """
  @spec call(Test.t(), module(), atom(), list(), keyword()) :: result()
  def call(%Test{} = test, mod, fun, args, opts \\ [])
      when is_atom(mod) and is_atom(fun) and is_list(args) do
    shape = Shape.validate!(Keyword.get(opts, :return, :value))
    results = validate_results!(Keyword.get(opts, :results, :one))
    Term.check_handles!(args, test.id)
    request(test, {:call, mod, fun, args, shape, results})
  end

  @doc """
  Pulls up to `count` elements from a cursor returned by a `results: :lazy`
  call; fewer once the enumeration is exhausted. The `:return` option shapes
  each element.
  """
  @spec next(Test.t(), Handle.t(), pos_integer(), keyword()) :: result()
  def next(%Test{} = test, %Handle{} = cursor, count \\ 1, opts \\ [])
      when is_integer(count) and count > 0 do
    shape = Shape.validate!(Keyword.get(opts, :return, :value))
    Term.check_handles!(cursor, test.id)
    request(test, {:next, cursor.id, count, shape})
  end

  @doc "Transfers (part of) a kept value, without running student code."
  @spec fetch(Test.t(), Handle.t(), Shape.t()) :: result()
  def fetch(%Test{} = test, %Handle{} = handle, shape \\ :value) do
    Term.check_handles!(handle, test.id)
    request(test, {:fetch, handle.id, Shape.validate!(shape)})
  end

  defp validate_results!(:one), do: :one
  defp validate_results!(:lazy), do: :lazy

  defp validate_results!({:all, limit}) when is_integer(limit) and limit >= 0,
    do: {:all, limit}

  defp validate_results!(other), do: raise(ArgumentError, "invalid results: #{inspect(other)}")

  defp request(%Test{id: id}, request) do
    payload = request |> :erlang.term_to_binary() |> Base.encode64()

    case host_request(%{type: "call", test_id: id, payload: payload}) do
      %{"outcome" => "ok", "payload" => payload, "output" => output} ->
        decode_result(payload, output, id)

      %{"outcome" => "timeout"} ->
        {:error, :timeout, ""}

      %{"outcome" => "crashed"} ->
        {:error, :crashed, ""}

      %{"outcome" => "output_limit"} ->
        {:error, :output_limit, ""}

      %{"outcome" => "protocol_error"} ->
        {:error, :protocol_error, ""}

      %{"error" => error} ->
        raise ArgumentError, "call failed: #{error}"
    end
  end

  defp decode_result(payload, output, test) do
    with {:ok, etf} <- Base.decode64(payload),
         {:ok, result} <- Term.decode(etf, test) do
      case result do
        {:ok, value} -> {:ok, value, output}
        {:error, reason} -> {:error, reason, output}
        _ -> {:error, :protocol_error, output}
      end
    else
      :error -> {:error, :protocol_error, output}
    end
  end

  @doc "Ends a test case with a score (clamped by the host to `[0, max_score]`)."
  @spec end_test(Test.t(), number(), String.t() | nil) :: :ok
  def end_test(%Test{id: id}, score, feedback \\ nil) when is_number(score) do
    request =
      %{type: "endTest", test_id: id, score: score}
      |> put_present(:feedback, feedback && to_string(feedback))

    case host_request(request) do
      %{"ok" => true} -> :ok
      %{"error" => error} -> raise ArgumentError, "end_test failed: #{error}"
    end
  end

  @doc """
  What the submission defines: `%{modules: [{"Solution", [{"fib", 1}]}]}`,
  with names as strings.
  """
  @spec compile_info() :: %{modules: [{String.t(), [{String.t(), arity()}]}]}
  def compile_info do
    case Process.get(:dp_compile_info) do
      {:raw, base64} ->
        info =
          with {:ok, etf} <- Base.decode64(base64),
               {:ok, %{modules: modules} = info} when is_list(modules) <- Term.decode(etf, nil) do
            info
          else
            _ -> %{modules: []}
          end

        Process.put(:dp_compile_info, info)
        info

      nil ->
        %{modules: []}

      info ->
        info
    end
  end

  @doc "Whether the submission defines the public function `mod.fun/arity`."
  @spec exported?(module(), atom(), arity()) :: boolean()
  def exported?(mod, fun, arity) do
    name = inspect(mod)
    fun = Atom.to_string(fun)
    Enum.any?(compile_info().modules, fn {m, funs} -> m == name and {fun, arity} in funs end)
  end

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  defp host_request(message) do
    id = System.unique_integer([:positive])
    Popcorn.JS.send(Map.merge(message, %{id: id, reply_to: self()}))

    # The host always replies; if it doesn't, the job deadline kills this VM.
    receive do
      {:wasm, %{"id" => ^id} = reply} -> reply
      %{"id" => ^id} = reply -> reply
    end
  end
end
