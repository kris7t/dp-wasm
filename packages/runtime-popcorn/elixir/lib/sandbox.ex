defmodule Sandbox do
  @moduledoc """
  Grader API. A grader script runs in its own VM; the submission runs in
  separate student VMs, one per test case, and is reached only through
  `call/4`.

      Sandbox.test "fib(10)", fn t ->
        case Sandbox.call(t, Solution, :fib, [10]) do
          {:ok, 55, _output} -> :pass
          other -> {:fail, "expected 55, got: \#{inspect(other)}"}
        end
      end

  Every value coming back from the student VM is untrusted data. Values are
  decoded with `:erlang.binary_to_term/2` in `[:safe]` mode, so atoms the
  grader never mentions cannot be received (`:unsafe_term`). Pids, ports,
  references and funs arrive as `Sandbox.Opaque` handles, which can be passed
  back to the student VM in later calls of the same test.
  """

  alias Sandbox.{Term, Test}

  @type reason ::
          {:raise, exception :: String.t(), message :: String.t()}
          | {:throw, String.t()}
          | {:exit, String.t()}
          | :timeout
          | :crashed
          | :output_limit
          | :protocol_error
          | :unsafe_term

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

  Arguments are sent as Erlang terms. Besides plain data, they may contain
  `Sandbox.Opaque` handles received earlier in the same test, and funs
  defined in the grader script (closures over `:erl_eval`, which exists in
  both VMs).

  After `:timeout`, `:crashed`, `:output_limit` or `:protocol_error`, the
  student VM is gone and every later call in the same test fails the same way.
  """
  @spec call(Test.t(), module(), atom(), list()) :: result()
  def call(%Test{id: id}, mod, fun, args) when is_atom(mod) and is_atom(fun) and is_list(args) do
    payload = {mod, fun, args} |> Term.encode() |> Base.encode64()

    case host_request(%{type: "call", test_id: id, payload: payload}) do
      %{"outcome" => "ok", "payload" => payload, "output" => output} ->
        decode_result(payload, output)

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

  defp decode_result(payload, output) do
    with {:ok, etf} <- Base.decode64(payload),
         {:ok, result} <- Term.decode(etf) do
      case result do
        {:ok, value} -> {:ok, value, output}
        {:error, reason} -> {:error, reason, output}
        _ -> {:error, :protocol_error, output}
      end
    else
      :error -> {:error, :unsafe_term, output}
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
               {:ok, %{modules: modules} = info} when is_list(modules) <- Term.decode(etf) do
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
