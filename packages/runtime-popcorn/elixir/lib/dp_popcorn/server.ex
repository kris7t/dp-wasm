defmodule DpPopcorn.Server do
  @moduledoc """
  Entry point for the host, registered as `:dp_runner`. The host sends
  `[operation | arguments]` with Popcorn's `call`; binary data travels as
  base64 because the bridge has no byte type in Popcorn 1.0.2.

    * `["compile", source, file]` (student VM)
    * `["load", artifact]` (student VM): also starts the test's session
    * `["call", payload]` (student VM): a call, next or fetch request
    * `["compileGrader", source, file, [[file, source], ...]]` (grader VM):
      compiles the included files in order, then the grader script as the
      body of `DpGrader.Script.run/0`, into an artifact (the modules'
      binaries)
    * `["grade", artifact]` (grader VM): loads a compiled grader and runs its
      script

  Compiling and grading run in separate processes so that the server can
  always reply. Calls are handled one at a time, in the session process. None
  of this is trusted by the host: student code can redefine this module.
  """
  use GenServer

  alias DpPopcorn.Student

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: :dp_runner)

  @impl true
  def init(nil), do: {:ok, %{session: nil}}

  @impl true
  def handle_call(["compile", source, file], from, state),
    do: async(from, fn -> Student.compile(source, file) end, state)

  def handle_call(["load", artifact], _from, state) do
    case Student.load(artifact) do
      {:ok, session} -> {:reply, %{ok: true}, %{state | session: session}}
      {:error, error} -> {:reply, %{ok: false, error: error}, state}
    end
  end

  def handle_call(["call", payload], _from, state),
    do: {:reply, Student.call(state.session, payload), state}

  def handle_call(["compileGrader", source, file, include], from, state),
    do: async(from, fn -> compile_grader(source, file, include) end, state)

  def handle_call(["grade", artifact], from, state),
    do: async(from, fn -> grade(artifact) end, state)

  defp async(from, fun, state) do
    spawn(fn -> GenServer.reply(from, fun.()) end)
    {:noreply, state}
  end

  defp compile_grader(source, file, include) do
    {result, diagnostics} =
      Code.with_diagnostics(fn ->
        try do
          modules =
            for [include_file, include_source] <- include,
                module <- Code.compile_string(include_source, include_file),
                do: module

          {:ok, modules ++ compile_script(source, file)}
        rescue
          error -> {:error, Exception.message(error)}
        end
      end)

    case result do
      {:ok, modules} ->
        %{ok: true, artifact: modules |> :erlang.term_to_binary() |> Base.encode64()}

      {:error, message} ->
        errors = for %{severity: :error} = d <- diagnostics, do: DpPopcorn.Diagnostics.format(d)
        %{ok: false, error: Enum.join(if(errors == [], do: [message], else: errors), "\n")}
    end
  end

  # The script's top-level code, as the body of a function: compiled once like
  # the included files, then run by each job.
  defp compile_script(source, file) do
    script = Code.string_to_quoted!(source, file: file, columns: true)

    quoted =
      quote do
        defmodule DpGrader.Script do
          @moduledoc false
          def run do
            unquote(script)
            :ok
          end
        end
      end

    Code.compile_quoted(quoted, file)
  end

  defp grade(artifact) do
    {pid, ref} =
      spawn_monitor(fn ->
        # From the host, built from the assignment's code alone: trusted.
        modules = artifact |> Base.decode64!() |> :erlang.binary_to_term()

        for {mod, binary} <- modules do
          {:module, ^mod} = :code.load_binary(mod, ~c"#{mod}", binary)
        end

        Sandbox.Term.allow_structs(for {mod, _} <- modules, do: mod)
        # Defined by the artifact, so not known when this module is compiled.
        apply(DpGrader.Script, :run, [])
      end)

    receive do
      {:DOWN, ^ref, :process, ^pid, :normal} -> %{ok: true}
      {:DOWN, ^ref, :process, ^pid, reason} -> %{ok: false, error: Exception.format_exit(reason)}
    end
  end
end
