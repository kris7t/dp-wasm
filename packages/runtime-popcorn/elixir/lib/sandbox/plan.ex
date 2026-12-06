defmodule Sandbox.Plan do
  @moduledoc false
  # A compiled grader script's tests. The script becomes the body of a module,
  # so its top level runs once, when the grader is compiled; `Sandbox.test`
  # registers each test there, with the values its body captures, and defines
  # the body as a function of them. `__tests__/0` is the plan the host gets;
  # `run_test/1` runs one test, in a grader VM reset after each test.

  @compiling {__MODULE__, :compiling}
  @modules {__MODULE__, :modules}

  @doc "Compiles a grader script into `module` (see `__before_compile__/1`)."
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

  @doc """
  Records the modules of the grader loaded into this VM (its script and
  included files), whose frames locate its errors.
  """
  @spec loaded([module()]) :: :ok
  def loaded(modules), do: :persistent_term.put(@modules, modules)

  @doc "The modules of the grader loaded into this VM."
  @spec modules() :: [module()]
  def modules, do: :persistent_term.get(@modules, [])

  @doc "Whether a grader script is being compiled (so there is no grader host)."
  @spec compiling?() :: boolean()
  def compiling?, do: Process.get(@compiling, false)

  defmacro __before_compile__(env) do
    tests = env.module |> Module.get_attribute(:sandbox_tests) |> Enum.reverse()

    plan =
      for {_body, name, opts, _values} <- tests do
        %{name: name, max_score: Keyword.get(opts, :max_score, 1)}
        |> put_present(:timeout, opts[:timeout])
        |> put_present(:grader_timeout, opts[:grader_timeout])
      end

    quote do
      @doc false
      def __tests__, do: unquote(Macro.escape(plan))

      @doc false
      def run_test(index) do
        {body, name, opts, values} = Enum.at(unquote(Macro.escape(tests)), index)
        Sandbox.run_test(name, opts, apply(__MODULE__, body, [values]))
      end
    end
  end

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  @doc """
  Registers a test of the script being compiled; returns the name of the
  function its body is defined as.
  """
  @spec register(module(), term(), term(), [{atom(), term()}]) :: atom()
  def register(module, name, opts, values) do
    unless Module.has_attribute?(module, :sandbox_tests) do
      raise ArgumentError,
            "Sandbox.test defines a test at the top level of a grader script, " <>
              "not in another module (#{inspect(module)})"
    end

    unless is_binary(name) and name != "" and String.length(name) <= 500,
      do: raise(ArgumentError, "a test name must be a string of 1 to 500 characters")

    unless Keyword.keyword?(opts), do: raise(ArgumentError, "test options must be a keyword list")
    Keyword.validate!(opts, [:max_score, :timeout, :grader_timeout])

    max_score = Keyword.get(opts, :max_score, 1)

    unless is_number(max_score) and max_score >= 0 and max_score <= 1_000_000 do
      raise ArgumentError,
            "the max_score of test #{inspect(name)} must be a number from 0 to 1000000, " <>
              "got: #{inspect(max_score)}"
    end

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
  `clauses` use, as variable ASTs. Hygienic variables, such as those of a
  macro that calls `Sandbox.test`, count too.
  """
  @spec captured(Macro.t(), Macro.Env.t()) :: [Macro.t()]
  def captured(clauses, env) do
    available = MapSet.new(Macro.Env.vars(env))

    {_, used} =
      Macro.prewalk(clauses, %{}, fn
        {name, meta, context} = var, used when is_atom(name) and is_atom(context) ->
          # How the compiler tells variables apart: a variable that a macro's
          # quote introduces gets that expansion's counter.
          key = {name, Keyword.get(meta, :counter, context)}
          {var, Map.put_new(used, key, {name, Keyword.take(meta, [:counter]), context})}

        node, used ->
          {node, used}
      end)

    for {key, var} <- Enum.sort(used), MapSet.member?(available, key), do: var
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
