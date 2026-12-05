defmodule DpPopcorn.Server do
  @moduledoc """
  Entry point for the host, registered as `:dp_runner`. The host sends
  `[operation | arguments]` with Popcorn's `call`; binary data travels as
  base64 because the bridge has no byte type in Popcorn 1.0.2.

    * `["compile", source, file]` (student VM)
    * `["load", artifact]` (student VM)
    * `["call", payload]` (student VM)
    * `["grade", source, file, info | nil]` (grader VM)

  Work runs in separate processes so that the server can always reply. None
  of this is trusted by the host: student code can redefine this module.
  """
  use GenServer

  alias DpPopcorn.Student

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: :dp_runner)

  @impl true
  def init(nil), do: {:ok, nil}

  @impl true
  def handle_call(["compile", source, file], from, state),
    do: async(from, fn -> Student.compile(source, file) end, state)

  def handle_call(["load", artifact], from, state),
    do: async(from, fn -> Student.load(artifact) end, state)

  def handle_call(["call", payload], from, state),
    do: async(from, fn -> Student.call(payload) end, state)

  def handle_call(["grade", source, file, info], from, state),
    do: async(from, fn -> grade(source, file, info) end, state)

  defp async(from, fun, state) do
    spawn(fn -> GenServer.reply(from, fun.()) end)
    {:noreply, state}
  end

  defp grade(source, file, info) do
    {pid, ref} =
      spawn_monitor(fn ->
        if is_binary(info), do: Process.put(:dp_compile_info, {:raw, info})
        Code.eval_string(source, [], file: file)
      end)

    receive do
      {:DOWN, ^ref, :process, ^pid, :normal} -> %{ok: true}
      {:DOWN, ^ref, :process, ^pid, reason} -> %{ok: false, error: Exception.format_exit(reason)}
    end
  end
end
