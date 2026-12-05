defmodule DpPopcorn.Server do
  @moduledoc """
  Entry point for the host, registered as `:dp_runner`. The host sends
  `[operation | arguments]` with Popcorn's `call`; binary data travels as
  base64 because the bridge has no byte type in Popcorn 1.0.2.

    * `["compile", source, file]` (student VM)
    * `["load", artifact]` (student VM): also starts the test's session
    * `["call", payload]` (student VM): a call, next or fetch request
    * `["grade", source, file, [[file, source], ...], info | nil]` (grader VM):
      compiles the included files in order, then evaluates the grader script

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

  def handle_call(["grade", source, file, include, info], from, state),
    do: async(from, fn -> grade(source, file, include, info) end, state)

  defp async(from, fun, state) do
    spawn(fn -> GenServer.reply(from, fun.()) end)
    {:noreply, state}
  end

  defp grade(source, file, include, info) do
    {pid, ref} =
      spawn_monitor(fn ->
        if is_binary(info), do: Process.put(:dp_compile_info, {:raw, info})

        for [include_file, include_source] <- include,
            do: Code.compile_string(include_source, include_file)

        Code.eval_string(source, [], file: file)
      end)

    receive do
      {:DOWN, ^ref, :process, ^pid, :normal} -> %{ok: true}
      {:DOWN, ^ref, :process, ^pid, reason} -> %{ok: false, error: Exception.format_exit(reason)}
    end
  end
end
