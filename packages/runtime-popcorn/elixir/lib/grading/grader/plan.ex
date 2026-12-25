defmodule Grader.Plan do
  @moduledoc false
  # A compiled grader script's tests. The script becomes the body of a module,
  # so its top level runs once, when the grader is compiled; `Grader.test`
  # registers each test then, with the values its body captures, and defines
  # the body as a function of them in the script's module: directly at its
  # top level, or when a function called there runs (see `register/5`), as if
  # the function were a macro. `__tests__/0` is the plan the host gets;
  # `run_test/1` runs one test, in a grader VM reset after each test;
  # `__structs__/0` lists the structs the script lets transferred values
  # contain (see `Grader.transfer_structs/1`).

  @compiling {__MODULE__, :compiling}
  # The environment of the grader module being compiled, at its top level.
  @grader {__MODULE__, :grader}
  @modules {__MODULE__, :modules}

  @doc "Compiles a grader script into `module` (see `__before_compile__/1`)."
  @spec compile(Macro.t(), module(), String.t()) :: [{module(), binary()}]
  def compile(script, module, file) do
    quoted =
      quote do
        defmodule unquote(module) do
          @moduledoc false
          @before_compile Grader.Plan
          Module.register_attribute(__MODULE__, :grader_tests, accumulate: true)
          Module.register_attribute(__MODULE__, :grader_structs, accumulate: true)
          Grader.Plan.__grader__(__ENV__)
          unquote(script)
        end
      end

    Process.put(@compiling, true)

    try do
      Code.compile_quoted(quoted, file)
    after
      Process.delete(@compiling)
      Process.delete(@grader)
    end
  end

  @doc false
  def __grader__(env), do: Process.put(@grader, env)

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

  @doc "Lets transferred values contain the structs of `modules` (see `Grader.transfer_structs/1`)."
  @spec transfer_structs([module()]) :: :ok
  def transfer_structs(modules) do
    grader = Process.get(@grader)

    unless grader && Module.open?(grader.module) do
      raise ArgumentError,
            "Grader.transfer_structs/1 must be called at the top level of a grader " <>
              "script, while it is compiled"
    end

    unless is_list(modules), do: raise(ArgumentError, "expected a list of modules")

    for mod <- modules do
      unless is_atom(mod) and Code.ensure_compiled(mod) == {:module, mod} and
               function_exported?(mod, :__struct__, 0) do
        raise ArgumentError, "Grader.transfer_structs/1: #{inspect(mod)} isn't a struct"
      end

      Module.put_attribute(grader.module, :grader_structs, mod)
    end

    :ok
  end

  defmacro __before_compile__(env) do
    tests = env.module |> Module.get_attribute(:grader_tests) |> Enum.reverse()
    structs = env.module |> Module.get_attribute(:grader_structs) |> Enum.uniq()

    plan =
      for {_body, name, opts, _values} <- tests do
        %{name: name, max_score: Keyword.get(opts, :max_score, 1)}
        |> put_present(:required, opts[:required])
        |> put_present(:timeout, opts[:timeout])
        |> put_present(:grader_timeout, opts[:grader_timeout])
      end

    quote do
      @doc false
      def __tests__, do: unquote(Macro.escape(plan))

      @doc false
      def __structs__, do: unquote(structs)

      @doc false
      def run_test(index) do
        {body, _name, opts, values} = Enum.at(unquote(Macro.escape(tests)), index)

        Grader.run_test(
          index,
          apply(__MODULE__, body, [values]),
          Keyword.get(opts, :feedback, :default)
        )
      end
    end
  end

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  @doc """
  A new name for a function of `module` that a test body is defined as.
  """
  @spec next_body(module()) :: atom()
  def next_body(module) do
    count = Module.get_attribute(module, :grader_body_count) || 0
    Module.put_attribute(module, :grader_body_count, count + 1)
    :"__grader_test_#{count}__"
  end

  @doc """
  The definition of a test body in a function (see `register/5`): the pattern
  of its captured values, and its callback, preceded by the aliases,
  requires and imports of `env`, since it will be compiled in the grader. Its
  module attributes are read now, as in the function.
  """
  @spec definition(Macro.Env.t(), [{atom(), Macro.t()}], Macro.t()) :: Macro.t()
  def definition(env, values, callback) do
    callback =
      Macro.prewalk(callback, fn
        {:@, _, [{name, _, context}]} when is_atom(name) and is_atom(context) ->
          Macro.escape(Module.get_attribute(env.module, name))

        node ->
          node
      end)

    aliases =
      for {as, module} <- env.aliases,
          do: quote(do: alias(unquote(module), as: unquote(as), warn: false))

    requires = for module <- env.requires, do: quote(do: require(unquote(module)))

    imports =
      for {module, imported} <- Enum.group_by(env.functions ++ env.macros, &elem(&1, 0)) do
        only = Enum.flat_map(imported, &elem(&1, 1))
        quote do: import(unquote(module), only: unquote(only), warn: false)
      end

    {values, {:__block__, [], aliases ++ requires ++ imports ++ [callback]}}
  end

  @doc """
  Registers a test of the script being compiled, at its top level; returns
  the name of the function its body is to be defined as.
  """
  @spec register(module(), term(), term(), [{atom(), term()}]) :: atom()
  def register(module, name, opts, values) do
    unless Module.has_attribute?(module, :grader_tests) do
      raise ArgumentError,
            "Grader.test defines a test at the top level of a grader script, " <>
              "or in a function or macro used there, not in another module's body " <>
              "(#{inspect(module)})"
    end

    body = next_body(module)
    add(module, body, name, opts, values)
    body
  end

  @doc """
  Registers a test from a function (`site` is where in it `Grader.test`
  is) called at the top level of the script being compiled, defining its body
  in the script's module like a test at the top level, once per site.
  """
  @spec register(term(), {Macro.t(), Macro.t()}, term(), term(), [{atom(), term()}]) :: :ok
  def register({module, _, file, line} = site, {pattern, block}, name, opts, values) do
    grader = Process.get(@grader)

    unless grader && Module.open?(grader.module) do
      raise ArgumentError,
            "Grader.test in #{inspect(module)} defines a test only when called at the " <>
              "top level of a grader script, while it is compiled"
    end

    sites = Module.get_attribute(grader.module, :grader_sites) || %{}

    body =
      Map.get_lazy(sites, site, fn ->
        body = next_body(grader.module)
        Module.put_attribute(grader.module, :grader_sites, Map.put(sites, site, body))
        definition = quote do: def(unquote(body)(unquote(pattern)), do: unquote(block))
        env = %{grader | file: file, line: line}
        locals = __MODULE__.Locals.traced(definition, env)
        if locals != [], do: raise(ArgumentError, local_calls(module, file, line, locals))
        body
      end)

    add(grader.module, body, name, opts, values)
  end

  # The body is compiled in the grader script's module, so a local call in it
  # would call that module's function, if any, rather than the function's
  # module's: a test body can't call its module's functions, which may well be
  # compile-only, as if from within.
  defp local_calls(module, file, line, locals) do
    calls =
      Enum.map_join(locals, ", ", fn {name, arity, meta} ->
        "#{name}/#{arity}" <> if(meta[:line], do: " at line #{meta[:line]}", else: "")
      end)

    {name, arity, _} = hd(locals)

    "Grader.test in #{inspect(module)} (#{Path.relative_to_cwd(file)}:#{line}) calls " <>
      "#{calls} as a local function, but the test is compiled into the grader script, " <>
      "not #{inspect(module)}: call #{inspect(module)}.#{name}/#{arity} remotely (if " <>
      "#{inspect(module)} isn't compile-only), or compute what the test needs outside it"
  end

  defp add(grader, body, name, opts, values) do
    unless is_binary(name) and name != "" and String.length(name) <= 500,
      do: raise(ArgumentError, "a test name must be a string of 1 to 500 characters")

    unless Keyword.keyword?(opts), do: raise(ArgumentError, "test options must be a keyword list")
    Keyword.validate!(opts, [:max_score, :required, :timeout, :grader_timeout, :feedback])

    feedback = Keyword.get(opts, :feedback)

    unless is_binary(feedback) or is_nil(feedback),
      do:
        raise(
          ArgumentError,
          "the feedback option of test #{inspect(name)} must be a string or nil"
        )

    max_score = Keyword.get(opts, :max_score, 1)

    unless is_number(max_score) and max_score >= 0 and max_score <= 1_000_000 and
             exact?(max_score) do
      raise ArgumentError,
            "the max_score of test #{inspect(name)} must be a number from 0 to 1000000, " <>
              "with at most 6 decimal places, got: #{inspect(max_score)}"
    end

    required = Keyword.get(opts, :required)

    unless required in [nil, true] or
             (is_number(required) and required > 0 and required <= max_score and
                exact?(required)) do
      raise ArgumentError,
            "the required option of test #{inspect(name)} must be true, or a score above 0 " <>
              "and at most its max_score (#{inspect(max_score)}), with at most 6 decimal " <>
              "places, got: #{inspect(required)}"
    end

    data!(opts, "the options of test #{inspect(name)}")

    for {var, value} <- values do
      data!(value, "variable #{var}, which test #{inspect(name)} uses,")
    end

    Module.put_attribute(grader, :grader_tests, {body, name, opts, values})
  end

  # Scores are exact to a micropoint, a millionth of a point (see the
  # coordinator's `ExactScore`): one with more decimal places, such as 1.0e-10,
  # could be met with no points.
  defp exact?(score) when is_integer(score), do: true
  defp exact?(score), do: round(score * 1_000_000) / 1_000_000 == score

  @doc """
  The variables of the surrounding code (where the macro is expanded) that
  `body` uses, as variable ASTs. Hygienic variables, such as those of a
  macro that calls `Grader.test`, count too.
  """
  @spec captured(Macro.t(), Macro.Env.t()) :: [Macro.t()]
  def captured(body, env) do
    available = MapSet.new(Macro.Env.vars(env))

    {_, used} =
      Macro.prewalk(body, %{}, fn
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

  defmodule Locals do
    @moduledoc false
    # A compiler tracer for the local calls of code being compiled.

    @key {__MODULE__, :calls}

    @doc "Evaluates `quoted` in `env`; returns the local calls it compiled, in order."
    def traced(quoted, env) do
      previous = Process.put(@key, [])

      try do
        Code.eval_quoted(quoted, [], %{env | tracers: [__MODULE__ | env.tracers]})

        Process.get(@key)
        |> Enum.reverse()
        |> Enum.uniq_by(fn {name, arity, _meta} -> {name, arity} end)
      after
        Process.put(@key, previous)
      end
    end

    def trace({kind, meta, name, arity}, _env) when kind in [:local_function, :local_macro] do
      Process.put(@key, [{name, arity, meta} | Process.get(@key, [])])
      :ok
    end

    def trace(_event, _env), do: :ok
  end
end
