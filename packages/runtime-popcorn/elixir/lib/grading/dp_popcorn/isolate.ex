defmodule DpPopcorn.Isolate do
  @moduledoc """
  Runs a function in a fresh, unlinked process. Results are plain data: exceptions become
  `{:raise, name, message}` with strings, so that graders can decode them
  without creating atoms.

  There is no timeout here; the host enforces deadlines by killing the VM.
  """

  @spec run((-> term())) :: {:ok, term()} | {:error, term()}
  def run(fun) do
    parent = self()
    tag = make_ref()

    {pid, monitor} =
      spawn_monitor(fn ->
        send(parent, {tag, capture(fun)})
      end)

    receive do
      {^tag, result} ->
        Process.demonitor(monitor, [:flush])
        result

      {:DOWN, ^monitor, :process, ^pid, reason} ->
        {:error, {:exit, inspect(reason)}}
    end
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
end
