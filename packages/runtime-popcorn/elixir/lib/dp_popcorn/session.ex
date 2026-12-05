defmodule DpPopcorn.Session do
  @moduledoc """
  The process in which all calls of a test run, one at a time. Values kept
  between calls (handles) stay on its heap and are never copied. Its group
  leader is a `DpPopcorn.Output` server; each reply carries the output written
  since the previous one, including output of processes the submission started.

  Exit signals are not trapped: if a linked process of the submission
  crashes, the session dies with it, as the caller would in a normal program.
  """

  alias DpPopcorn.{Cursor, Output, Transfer}

  @spec start() :: pid()
  def start, do: spawn(&init/0)

  @doc "Runs a request in the session; returns `{encoded_result, output}`."
  @spec request(pid(), tuple()) :: {{:ok | :error, term()}, String.t()}
  def request(session, request) do
    ref = Process.monitor(session)
    send(session, {:dp_request, self(), ref, request})

    receive do
      {:dp_reply, ^ref, reply} ->
        Process.demonitor(ref, [:flush])
        reply

      {:DOWN, ^ref, :process, _pid, reason} ->
        {{:error, Transfer.encode({:exit, inspect(reason)})}, ""}
    end
  end

  defp init do
    output = Output.start()
    Process.group_leader(self(), output)
    loop(output, Transfer.new_table())
  end

  defp loop(io, table) do
    receive do
      {:dp_request, from, ref, request} ->
        {result, table} = run(request, table)
        send(from, {:dp_reply, ref, {result, Output.flush(io)}})
        loop(io, table)
    end
  end

  defp run(request, table) do
    {encoded, table} = handle(request, table)
    {{:ok, encoded}, table}
  catch
    :throw, {Transfer, reason} ->
      {{:error, Transfer.encode(reason)}, table}

    :error, reason ->
      exception = Exception.normalize(:error, reason, __STACKTRACE__)
      error = {:raise, inspect(exception.__struct__), Exception.message(exception)}
      {{:error, Transfer.encode(error)}, table}

    :throw, value ->
      {{:error, Transfer.encode({:throw, inspect(value)})}, table}

    :exit, reason ->
      {{:error, Transfer.encode({:exit, inspect(reason)})}, table}
  end

  defp handle({:call, mod, fun, args, shape, results}, table) do
    result = apply(mod, fun, Transfer.resolve(args, table))

    case results do
      :one -> Transfer.shape(result, shape, table)
      {:all, limit} -> Transfer.shape(Enum.take(result, limit), [shape], table)
      :lazy -> Transfer.keep(Cursor.new(result), table)
    end
  end

  defp handle({:next, id, count, shape}, table) do
    case Transfer.lookup(table, id) do
      %Cursor{} = cursor ->
        {items, cursor} = Cursor.pull(cursor, count)
        Transfer.shape(items, [shape], Transfer.replace(table, id, cursor))

      _other ->
        throw({Transfer, {:not_a_cursor, id}})
    end
  end

  defp handle({:fetch, id, shape}, table) do
    Transfer.shape(Transfer.lookup(table, id), shape, table)
  end
end
