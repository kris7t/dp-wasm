defmodule DpPopcorn.Session do
  @moduledoc """
  The process in which all calls of a test run, one at a time. Values kept
  between calls (handles) stay on its heap and are never copied.

  Exit signals are not trapped: if a linked process of the submission
  crashes, the session dies with it, as the caller would in a normal program.
  """

  alias DpPopcorn.{Cursor, Transfer}

  @doc "Starts a session in `scope`, so that resetting the VM ends it, and what it started."
  @spec start(DpPopcorn.Reset.t()) :: pid()
  def start(scope) do
    spawn(fn ->
      DpPopcorn.Reset.enter(scope)
      loop(Transfer.new_table())
    end)
  end

  @stop_timeout 1_000

  @doc """
  Ends the session, with the values it keeps, and returns once it is gone.
  It exits normally, so processes the submission linked to it live on, as
  they would after a normal program's caller returned. Between tests it has
  no request to finish; if it doesn't end in time anyway, it is killed.
  """
  @spec stop(pid()) :: :ok
  def stop(session) do
    ref = Process.monitor(session)
    send(session, :dp_stop)

    receive do
      {:DOWN, ^ref, :process, _pid, _reason} -> :ok
    after
      @stop_timeout ->
        Process.exit(session, :kill)

        receive do
          {:DOWN, ^ref, :process, _pid, _reason} -> :ok
        end
    end
  end

  @doc "Runs a request in the session and returns the encoded result."
  @spec request(pid(), tuple()) :: {:ok | :error, term()}
  def request(session, request) do
    ref = Process.monitor(session)
    send(session, {:dp_request, self(), ref, request})

    receive do
      {:dp_reply, ^ref, reply} ->
        Process.demonitor(ref, [:flush])
        reply

      {:DOWN, ^ref, :process, _pid, reason} ->
        {:error, Transfer.encode({:exit, inspect(reason)})}
    end
  end

  defp loop(table) do
    receive do
      {:dp_request, from, ref, request} ->
        {result, table} = run(request, table)
        send(from, {:dp_reply, ref, result})
        loop(table)

      :dp_stop ->
        :ok
    end
  end

  defp run({operation, id}, table) when operation in [:stream_next, :stream_close] do
    {cursor, table} = Transfer.take_cursor(table, id)
    run({operation, id, cursor}, table)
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

  defp handle({:call, mod, fun, args, shape}, table) do
    result = apply(mod, fun, Transfer.resolve(args, table))
    Transfer.shape(result, shape, table)
  end

  defp handle({:stream_open, id}, table) do
    case Transfer.lookup(table, id) do
      {:stream_source, enumerable, shape} ->
        {{:"$h", cursor_id}, table} = Transfer.keep(Cursor.new(enumerable, shape), table)
        {cursor_id, table}

      _ ->
        throw({Transfer, {:invalid_handle, id}})
    end
  end

  defp handle({:stream_next, id, %Cursor{} = cursor}, table) do
    case Cursor.next(cursor, table) do
      {[], nil, table} -> {[], table}
      {items, cursor, table} -> {items, Transfer.replace(table, id, cursor)}
    end
  end

  defp handle({:stream_next, id, nil}, _table),
    do: throw({Transfer, {:invalid_handle, id}})

  defp handle({:stream_close, _id, cursor}, table) do
    if cursor != nil, do: Cursor.close(cursor)
    Transfer.shape(:ok, :value, table)
  end

  defp handle({:fetch, id, shape}, table) do
    Transfer.shape(Transfer.lookup(table, id), shape, table)
  end
end
