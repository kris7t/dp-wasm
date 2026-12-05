defmodule DpPopcorn.Isolate do
  @moduledoc """
  Runs a function in a fresh, unlinked process with its output (and that of
  any process it spawns) captured. Results are plain data: exceptions become
  `{:raise, name, message}` with strings, so that graders can decode them
  without creating atoms.

  There is no timeout here; the host enforces deadlines by killing the VM.
  """

  @max_output 64 * 1024

  @spec run((-> term())) :: {{:ok, term()} | {:error, term()}, String.t()}
  def run(fun) do
    {:ok, io} = StringIO.open("")
    parent = self()
    tag = make_ref()

    {pid, monitor} =
      spawn_monitor(fn ->
        Process.group_leader(self(), io)
        send(parent, {tag, capture(fun)})
      end)

    result =
      receive do
        {^tag, result} ->
          Process.demonitor(monitor, [:flush])
          result

        {:DOWN, ^monitor, :process, ^pid, reason} ->
          {:error, {:exit, inspect(reason)}}
      end

    {_input, output} = StringIO.contents(io)
    StringIO.close(io)
    {result, truncate(output)}
  end

  defp capture(fun) do
    {:ok, fun.()}
  catch
    :error, reason ->
      exception = Exception.normalize(:error, reason, __STACKTRACE__)
      {:error, {:raise, inspect(exception.__struct__), Exception.message(exception)}}

    :throw, value ->
      {:error, {:throw, inspect(value)}}

    :exit, reason ->
      {:error, {:exit, inspect(reason)}}
  end

  defp truncate(output) when byte_size(output) <= @max_output, do: output
  defp truncate(output), do: binary_part(output, 0, @max_output) <> "\n... (truncated)"
end
