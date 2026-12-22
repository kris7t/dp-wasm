defmodule DpPopcorn.Language.Server do
  @moduledoc """
  Answers the editor's requests in the language bundle, registered as
  `:dp_runner` in place of `DpPopcorn.Server`:

    * `["complete", source, line, column]`
    * `["hover", source, line, column]`
    * `["signature", source, line, column]`
    * `["format", source]`
    * `["check", source, file, timeout]`: compiles the source, which runs
      its macros and module bodies, for at most `timeout` ms

  Each request carries the whole source and runs in a process of its own, so
  that a slow compile doesn't hold completion up. See `DpPopcorn.Language`.

  None of this is trusted by the host: the student's code runs in this VM
  when it is compiled, and may when it is analysed (ElixirSense evaluates
  computed documentation).
  """
  use GenServer

  alias DpPopcorn.Language

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: :dp_runner)

  @impl true
  def init(nil), do: {:ok, nil}

  @impl true
  def handle_call([operation | args], from, state) do
    spawn(fn ->
      reply =
        try do
          %{ok: true, value: run(operation, args)}
        catch
          kind, reason -> %{ok: false, error: Exception.format(kind, reason, __STACKTRACE__)}
        end

      GenServer.reply(from, reply)
    end)

    {:noreply, state}
  end

  defp run("complete", [source, line, column]), do: Language.complete(source, line, column)
  defp run("hover", [source, line, column]), do: Language.hover(source, line, column)
  defp run("signature", [source, line, column]), do: Language.signature(source, line, column)
  defp run("format", [source]), do: Language.format(source)
  defp run("check", [source, file, timeout]), do: Language.check(source, file, timeout)
end
