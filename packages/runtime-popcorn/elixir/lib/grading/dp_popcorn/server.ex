defmodule DpPopcorn.Server do
  @moduledoc """
  Entry point for the host, registered as `:dp_runner`. The host sends
  `[operation | arguments]` with Popcorn's `call`; binary data travels as
  base64 because the bridge has no byte type in Popcorn 1.0.2.

    * `["compile", source, file]` (student VM)
    * `["load", artifact]` (student VM): loads the submission, unless this
      VM already has it, and starts the test's session, ending the last one
    * `["call", payload]` (student VM): a call, next or fetch request
    * `["compileGrader", source, file, include, compile_only]` (grader VM),
      with files as `[file, source]` pairs: compiles the compile-only files
      (left out of the artifact), the included files in order, then the
      grader script, whose top level runs then and registers its tests: the
      artifact is the script's module's BEAM binary, and the other modules'
      are separate (`modules`), so that graders compiled from the same files
      share them, byte for byte
    * `["grade", artifact, modules, index, run]` (grader VM): loads a compiled
      grader (unless this VM already has it) and runs its test number `index`, in
      the order of the plan `compileGrader` returns. Grader events carry `run`
      to identify the invocation.
    * `["reset"]`: undoes what the tests since the last reset left behind
      (see `DpPopcorn.Reset`), so that the VM can run another test as if it
      hadn't run them; replies whether that worked as `ok`. A student VM
      returns to before it loaded the submission, a grader VM to after it
      loaded the grader.

  Compiling and grading run in separate processes so that the server can
  always reply. Calls are handled one at a time, in the session process.
  Tests run in a `DpPopcorn.Reset` scope, from the first `load` or `grade`
  after booting or resetting. None of this is trusted by the host: student
  code can redefine this module.
  """
  use GenServer

  alias DpPopcorn.{GraderContext, Reset, Session, Student}

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: :dp_runner)

  @impl true
  def init(nil) do
    GraderContext.init()
    {:ok, %{session: nil, scope: nil, loaded: nil}}
  end

  @impl true
  def handle_call(["compile", source, file], from, state),
    do: async(from, fn -> Student.compile(source, file) end, state)

  def handle_call(["load", artifact], _from, state) do
    # Without a reset since, the last test's session would otherwise keep
    # what it kept for that test (see `DpPopcorn.Session.stop/1`).
    if state.session, do: Session.stop(state.session)
    # Before the submission loads, so that resetting unloads it.
    scope = state.scope || Reset.scope()
    hash = :erlang.md5(artifact)
    state = %{state | session: nil, scope: scope}

    case Student.load(artifact, scope, state.loaded == hash) do
      {:ok, session} -> {:reply, %{ok: true}, %{state | session: session, loaded: hash}}
      {:error, error} -> {:reply, %{ok: false, error: error}, state}
    end
  end

  def handle_call(["call", payload], _from, state),
    do: {:reply, Student.call(state.session, payload), state}

  def handle_call(["compileGrader", source, file, include, compile_only], from, state),
    do: async(from, fn -> compile_grader(source, file, include, compile_only) end, state)

  def handle_call(["grade", artifact, modules, index, run], from, state) do
    case load_grader(artifact, modules) do
      :ok ->
        # After the grader loads, so that it stays loaded.
        {leader, scope} = Reset.test_leader(state.scope || Reset.scope())
        async(from, fn -> grade(leader, index, run) end, %{state | scope: scope})

      {:error, error} ->
        {:reply, %{ok: false, error: error}, state}
    end
  end

  def handle_call(["reset"], _from, state) do
    ok = is_nil(state.scope) or Reset.restore(state.scope) == :ok
    {:reply, %{ok: ok}, %{state | session: nil, scope: nil, loaded: nil}}
  end

  defp async(from, fun, state) do
    spawn(fn -> GenServer.reply(from, fun.()) end)
    {:noreply, state}
  end

  defp compile_grader(source, file, include, compile_only) do
    {result, diagnostics} =
      Code.with_diagnostics(fn ->
        try do
          # Record the runtime's modules before loading any assignment code.
          runtime =
            Map.new(:code.all_available(), fn {name, file, _} -> {to_string(name), file} end)

          # Loaded for compile-time code only, e.g. a reference solution.
          compile_only = for {mod, _} <- compile_files(compile_only), do: mod
          modules = compile_files(include) ++ compile_script(source, file)

          case invalid_calls(modules, compile_only, runtime) ++ missing_structs(modules) do
            [] -> {:ok, modules}
            errors -> {:invalid, errors}
          end
        catch
          # E.g. raised by the script's top level, or a reference solution it
          # calls: where in the grader's files, since there is no diagnostic.
          kind, reason ->
            files = [file | for([name, _] <- include ++ compile_only, do: name)]
            {:error, DpPopcorn.Diagnostics.failure(kind, reason, __STACKTRACE__, files).message}
        end
      end)

    case result do
      {:ok, modules} ->
        # The tests the script registered, for the host to run one by one.
        tests = apply(DpGrader.Script, :__tests__, [])

        {[{DpGrader.Script, script}], others} =
          Enum.split_with(modules, &(elem(&1, 0) == DpGrader.Script))

        %{
          ok: true,
          artifact: Base.encode64(script),
          modules: for({_, binary} <- others, do: Base.encode64(binary)),
          tests: tests
        }

      {:invalid, errors} ->
        %{ok: false, error: Enum.map_join(errors, "\n", &validation_message(&1, diagnostics))}

      {:error, message} ->
        errors = for %{severity: :error} = d <- diagnostics, do: DpPopcorn.Diagnostics.format(d)
        %{ok: false, error: Enum.join(if(errors == [], do: [message], else: errors), "\n")}
    end
  end

  defp compile_files(files) do
    for [file, source] <- files, module <- Code.compile_string(source, file), do: module
  end

  # Validate the retained BEAM imports against the compiled artifact and
  # the bundled runtime. Computed targets of apply/3 resolve at run time.
  defp invalid_calls(modules, compile_only, runtime) do
    metadata =
      for {mod, binary} <- modules do
        {:ok, {^mod, [imports: imports, exports: exports]}} =
          :beam_lib.chunks(binary, [:imports, :exports])

        {mod, imports, MapSet.new(exports)}
      end

    exports = Map.new(metadata, fn {mod, _, exports} -> {mod, exports} end)
    compile_only = MapSet.new(compile_only)

    runtime_modules =
      for {_, imports, _} <- metadata,
          {callee, _, _} <- imports,
          not Map.has_key?(exports, callee),
          not MapSet.member?(compile_only, callee),
          uniq: true,
          do: callee

    runtime_exports =
      Map.new(runtime_modules, fn mod -> {mod, runtime_exports(mod, runtime)} end)

    available = Map.merge(runtime_exports, exports)

    for {mod, imports, _} <- metadata,
        {callee, fun, arity} = mfa <- imports,
        problem = invalid_call(callee, fun, arity, available, compile_only),
        uniq: true do
      {mod, mfa, problem}
    end
  end

  defp runtime_exports(mod, runtime) do
    case Map.fetch(runtime, Atom.to_string(mod)) do
      {:ok, file} when is_list(file) ->
        case :beam_lib.chunks(file, [:exports]) do
          {:ok, {^mod, [exports: exports]}} -> MapSet.new(exports)
          _ -> MapSet.new()
        end

      {:ok, :preloaded} ->
        MapSet.new(mod.module_info(:exports))

      _ ->
        MapSet.new()
    end
  end

  defp invalid_call(callee, fun, arity, exports, compile_only) do
    cond do
      MapSet.member?(compile_only, callee) ->
        :compile_only

      Map.has_key?(exports, callee) and MapSet.member?(exports[callee], {fun, arity}) ->
        nil

      true ->
        :undefined
    end
  end

  defp validation_message({mod, {callee, fun, arity}, :compile_only}, _diagnostics) do
    "#{caller_name(mod)} calls #{inspect(callee)}.#{fun}/#{arity} at run time, but " <>
      "#{inspect(callee)} is compile-only: use it at the top level of the script, " <>
      "e.g. to compute expected answers that tests capture"
  end

  defp validation_message({mod, {callee, fun, arity}, :undefined}, diagnostics) do
    target = Exception.format_mfa(callee, fun, arity)

    diagnostic =
      Enum.find(diagnostics, fn diagnostic ->
        String.starts_with?(diagnostic.message, target <> " is undefined") and
          match?([{^mod, _, _, _} | _], diagnostic[:stacktrace])
      end)

    if diagnostic do
      DpPopcorn.Diagnostics.format(%{diagnostic | severity: :error})
    else
      "#{caller_name(mod)} calls #{target} at run time, but it is undefined"
    end
  end

  defp validation_message(message, _diagnostics), do: message

  defp caller_name(DpGrader.Script), do: "The grader script"
  defp caller_name(mod), do: inspect(mod)

  # Structs the script lets transferred values contain must be in the
  # artifact, so that they are loaded when tests run.
  defp missing_structs(modules) do
    loaded = for {mod, _} <- modules, do: mod

    for mod <- apply(DpGrader.Script, :__structs__, []), mod not in loaded do
      "Grader.transfer_structs/1: #{inspect(mod)} isn't defined in the grader script " <>
        "or its included files (compile-only modules aren't loaded when tests run)"
    end
  end

  # The script becomes the body of a module: its top level runs now, once,
  # registering its tests, which run for each submission (see Grader.Plan).
  defp compile_script(source, file) do
    source
    |> Code.string_to_quoted!(file: file, columns: true)
    |> Grader.Plan.compile(DpGrader.Script, file)
  end

  @loaded_grader {__MODULE__, :loaded_grader}

  defp grade(leader, index, run) do
    runner = self()
    token = make_ref()

    {pid, ref} =
      spawn_monitor(fn ->
        GraderContext.enter(leader, run, runner, token)
        # Defined by the artifact, so not known when this module is compiled.
        apply(DpGrader.Script, :run_test, [index])
      end)

    try do
      receive do
        {:grader_verdict, ^token, source, result} ->
          GraderContext.leave(leader, pid, run)

          if source != pid, do: Process.exit(pid, :kill)

          receive do
            {:DOWN, ^ref, :process, ^pid, _} -> :ok
          end

          Grader.end_test(run, result)
          %{ok: true}

        {:DOWN, ^ref, :process, ^pid, :normal} ->
          %{ok: false, error: "the test returned without a verdict"}

        {:DOWN, ^ref, :process, ^pid, reason} ->
          %{ok: false, error: Exception.format_exit(reason)}
      end
    catch
      kind, reason -> %{ok: false, error: Exception.format(kind, reason, __STACKTRACE__)}
    after
      GraderContext.leave(leader, pid, run)
    end
  end

  # Once per VM: the tests of a grader share its VM, one after another.
  defp load_grader(artifact, modules) do
    hash = :erlang.md5(:erlang.term_to_binary([artifact | modules]))

    if :persistent_term.get(@loaded_grader, nil) != hash do
      # From the host, built from the assignment's code alone: trusted. The
      # script's module last, after the modules it uses.
      loaded =
        for base64 <- modules ++ [artifact] do
          binary = Base.decode64!(base64)
          {:ok, {mod, []}} = :beam_lib.chunks(binary, [])
          {:module, ^mod} = :code.load_binary(mod, ~c"#{mod}", binary)
          mod
        end

      # Defined by the artifact, so not known when this module is compiled.
      Grader.Term.allow_structs(apply(DpGrader.Script, :__structs__, []))
      Grader.Plan.loaded(loaded)
      :persistent_term.put(@loaded_grader, hash)
    end

    :ok
  rescue
    error -> {:error, Exception.message(error)}
  end
end
