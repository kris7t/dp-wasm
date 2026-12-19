defmodule DpPopcorn.TestRunner do
  @moduledoc false
  # Registered as `:dp_test_runner` in the test bundle only. The host sends
  # `["run", files, options]`, with files as `[file, source]` pairs and
  # options as `[name, value]` pairs (`"seed"`), and gets ExUnit's summary.
  use GenServer

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: :dp_test_runner)

  @impl true
  def init(nil), do: {:ok, nil}

  @impl true
  def handle_call(["run", files, options], from, state) do
    spawn(fn -> GenServer.reply(from, run(files, options)) end)
    {:noreply, state}
  end

  defp run(files, options) do
    ExUnit.start(Keyword.put(configuration(options), :autorun, false))
    for [file, source] <- files, do: Code.compile_string(source, file)
    ExUnit.run()
  end

  defp configuration(options) do
    for ["seed", seed] <- options, do: {:seed, seed}
  end
end
