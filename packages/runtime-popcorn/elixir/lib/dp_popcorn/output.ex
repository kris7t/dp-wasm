defmodule DpPopcorn.Output do
  @moduledoc """
  The session's group leader: an I/O server that collects output up to a
  limit and drops the rest, so that flooding output can't exhaust memory.
  Input is not supported.
  """

  @limit 64 * 1024

  @spec start() :: pid()
  def start, do: spawn(fn -> loop([], 0, false) end)

  @doc "Returns and clears the collected output."
  @spec flush(pid()) :: String.t()
  def flush(server) do
    ref = Process.monitor(server)
    send(server, {:dp_flush, self(), ref})

    receive do
      {:dp_output, ^ref, output} ->
        Process.demonitor(ref, [:flush])
        output

      {:DOWN, ^ref, :process, _, _} ->
        ""
    end
  end

  defp loop(acc, size, truncated) do
    receive do
      {:io_request, from, reply_as, request} ->
        {reply, acc, size, truncated} = request(request, acc, size, truncated)
        send(from, {:io_reply, reply_as, reply})
        loop(acc, size, truncated)

      {:dp_flush, from, ref} ->
        output = IO.iodata_to_binary(Enum.reverse(acc))
        output = if truncated, do: output <> "\n... (output truncated)", else: output
        send(from, {:dp_output, ref, output})
        loop([], 0, false)

      _other ->
        loop(acc, size, truncated)
    end
  end

  defp request({:put_chars, encoding, chars}, acc, size, truncated) do
    put(to_binary(encoding, chars), acc, size, truncated)
  end

  defp request({:put_chars, encoding, mod, fun, args}, acc, size, truncated) do
    put(to_binary(encoding, apply(mod, fun, args)), acc, size, truncated)
  rescue
    _ -> {{:error, :put_chars}, acc, size, truncated}
  end

  defp request({:requests, requests}, acc, size, truncated) do
    Enum.reduce(requests, {:ok, acc, size, truncated}, fn
      request, {:ok, acc, size, truncated} -> request(request, acc, size, truncated)
      _request, error -> error
    end)
  end

  defp request({:setopts, _opts}, acc, size, truncated), do: {:ok, acc, size, truncated}

  defp request(:getopts, acc, size, truncated),
    do: {[binary: true, encoding: :unicode], acc, size, truncated}

  defp request(_request, acc, size, truncated), do: {{:error, :enotsup}, acc, size, truncated}

  defp put(binary, acc, size, truncated) do
    room = @limit - size

    cond do
      byte_size(binary) <= room -> {:ok, [binary | acc], size + byte_size(binary), truncated}
      room > 0 -> {:ok, [binary_part(binary, 0, room) | acc], @limit, true}
      true -> {:ok, acc, size, true}
    end
  end

  defp to_binary(:unicode, chars), do: IO.chardata_to_string(chars)
  defp to_binary(_latin1, chars), do: :erlang.iolist_to_binary(chars)
end
