defmodule Sandbox.Plan do
  @moduledoc false
  # A compiled grader script's tests. The script becomes the body of a module,
  # so its top level runs once, when the grader is compiled; `Sandbox.test`
  # registers each test there, with the values its body captures, and defines
  # the body as a function of them. `run/0` runs the registered tests, in
  # order, for each submission.

  @compiling {__MODULE__, :compiling}

  @doc "Compiles a grader script into `module`, whose `run/0` runs its tests."
  @spec compile(Macro.t(), module(), String.t()) :: [{module(), binary()}]
  def compile(script, module, file) do
    quoted =
      quote do
        defmodule unquote(module) do
          @moduledoc false
          @before_compile Sandbox.Plan
          Module.register_attribute(__MODULE__, :sandbox_tests, accumulate: true)
          unquote(script)
        end
      end

    Process.put(@compiling, true)

    try do
      Code.compile_quoted(quoted, file)
    after
      Process.delete(@compiling)
    end
  end

  @doc "Whether a grader script is being compiled (so there is no grader host)."
  @spec compiling?() :: boolean()
  def compiling?, do: Process.get(@compiling, false)

  defmacro __before_compile__(env) do
    tests = env.module |> Module.get_attribute(:sandbox_tests) |> Enum.reverse()

    quote do
      def run do
        for {body, name, opts, values} <- unquote(Macro.escape(tests)) do
          Sandbox.run_test(name, opts, apply(__MODULE__, body, [values]))
        end

        :ok
      end
    end
  end

  @doc """
  Registers a test of the script being compiled; returns the name of the
  function its body is defined as.
  """
  @spec register(module(), term(), term(), map()) :: atom()
  def register(module, name, opts, values) do
    unless Module.has_attribute?(module, :sandbox_tests) do
      raise ArgumentError,
            "Sandbox.test defines a test at the top level of a grader script, " <>
              "not in another module (#{inspect(module)})"
    end

    unless is_binary(name), do: raise(ArgumentError, "a test name must be a string")
    unless Keyword.keyword?(opts), do: raise(ArgumentError, "test options must be a keyword list")
    data!(opts, "the options of test #{inspect(name)}")

    for {var, value} <- values do
      data!(value, "variable #{var}, which test #{inspect(name)} uses,")
    end

    body = :"__sandbox_test_#{length(Module.get_attribute(module, :sandbox_tests))}__"
    Module.put_attribute(module, :sandbox_tests, {body, name, opts, values})
    body
  end

  @doc """
  The variables of the surrounding code (where the macro is expanded) that
  `clauses` use.
  """
  @spec captured(Macro.t(), Macro.Env.t()) :: [atom()]
  def captured(clauses, env) do
    available = for {name, nil} <- Macro.Env.vars(env), into: MapSet.new(), do: name

    {_, used} =
      Macro.prewalk(clauses, MapSet.new(), fn
        {name, _, nil} = var, used when is_atom(name) -> {var, MapSet.put(used, name)}
        node, used -> {node, used}
      end)

    used |> MapSet.intersection(available) |> Enum.sort()
  end

  # Captured values and options are embedded in the compiled grader, so they
  # must be data: pids, references, ports and funs mean nothing there.
  defp data!(value, what) do
    unless data?(value) do
      raise ArgumentError,
            "#{what} must be plain data (no pids, references, ports or funs), " <>
              "got: #{inspect(value, limit: 10)}"
    end
  end

  defp data?(value) when is_list(value), do: list_data?(value)
  defp data?(value) when is_tuple(value), do: value |> Tuple.to_list() |> list_data?()
  defp data?(value) when is_map(value), do: value |> :maps.to_list() |> list_data?()

  defp data?(value),
    do: not (is_pid(value) or is_reference(value) or is_port(value) or is_function(value))

  defp list_data?([]), do: true
  defp list_data?([h | t]), do: data?(h) and list_data?(t)
  defp list_data?(t), do: data?(t)
end
