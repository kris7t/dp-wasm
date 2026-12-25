defmodule DpPopcorn.Language.Server do
  @moduledoc """
  Answers the editor's requests in the language bundle, registered as
  `:dp_runner` in place of `DpPopcorn.Server`:

    * `["complete", source, line, column]`
    * `["hover", source, line, column]`
    * `["signature", source, line, column]`
    * `["format", source]`
    * `["check", epoch, source, file]`: parses the source
    * `["cancelCheck", epoch]`: ends that check, if it still runs, which
      then fails. The host decides which to cancel, and has one at most of
      each epoch.

  Each request carries the whole source and runs in a process of its own, so
  that none holds up another. See `DpPopcorn.Language`.

  None of this runs the student's code (ElixirSense is patched not to evaluate
  documentation), but the host doesn't rely on that: it trusts no reply.
  """
  use GenServer

  alias DpPopcorn.Language

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: :dp_runner)

  # The running checks: their processes and whom to reply, by epoch.
  @impl true
  def init(nil), do: {:ok, %{}}

  @impl true
  def handle_call(["check", epoch | args], from, checks) do
    server = self()
    # The server replies, so that a check is either cancelled or done.
    pid = spawn(fn -> send(server, {:checked, epoch, answer("check", args)}) end)
    {:noreply, Map.put(checks, epoch, {pid, from})}
  end

  def handle_call(["cancelCheck", epoch], _from, checks) do
    {check, checks} = Map.pop(checks, epoch)

    with {pid, from} <- check do
      Process.exit(pid, :kill)
      GenServer.reply(from, %{ok: false, error: "The check was cancelled."})
    end

    {:reply, %{ok: true, value: nil}, checks}
  end

  def handle_call([operation | args], from, checks) do
    spawn(fn -> GenServer.reply(from, answer(operation, args)) end)
    {:noreply, checks}
  end

  @impl true
  def handle_info({:checked, epoch, reply}, checks) do
    {check, checks} = Map.pop(checks, epoch)
    with {_pid, from} <- check, do: GenServer.reply(from, reply)
    {:noreply, checks}
  end

  defp answer(operation, args) do
    %{ok: true, value: run(operation, args)}
  catch
    kind, reason -> %{ok: false, error: Exception.format(kind, reason, __STACKTRACE__)}
  end

  defp run("complete", [source, line, column]), do: Language.complete(source, line, column)
  defp run("hover", [source, line, column]), do: Language.hover(source, line, column)
  defp run("signature", [source, line, column]), do: Language.signature(source, line, column)
  defp run("format", [source]), do: Language.format(source)
  defp run("check", [source, file]), do: Language.check(source, file)
end
