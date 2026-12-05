defmodule Sandbox.Term do
  @moduledoc false
  # Encoding of call arguments and decoding of results from the student VM.

  alias Sandbox.Opaque

  @doc """
  Decodes ETF from the student VM. `[:safe]` refuses atoms this VM has never
  seen (the grader's own atoms exist once its script is parsed). Pids,
  references, ports and funs become `Sandbox.Opaque` handles; handles forged
  by the student VM are rejected.
  """
  @spec decode(binary()) :: {:ok, term()} | :error
  def decode(etf) do
    {:ok, etf |> :erlang.binary_to_term([:safe]) |> wrap()}
  rescue
    ArgumentError -> :error
  catch
    :forged -> :error
  end

  @doc "Encodes call arguments, turning `Sandbox.Opaque` handles back into their values."
  @spec encode(term()) :: binary()
  def encode(term), do: term |> unwrap() |> :erlang.term_to_binary()

  defp wrap(t) when is_pid(t) or is_reference(t) or is_port(t) or is_function(t),
    do: %Opaque{etf: :erlang.term_to_binary(t)}

  defp wrap(%{__struct__: Opaque}), do: throw(:forged)
  defp wrap([h | t]), do: [wrap(h) | wrap(t)]
  defp wrap(t) when is_tuple(t), do: t |> Tuple.to_list() |> Enum.map(&wrap/1) |> List.to_tuple()
  defp wrap(t) when is_map(t), do: Map.new(t, fn {k, v} -> {wrap(k), wrap(v)} end)
  defp wrap(t), do: t

  defp unwrap(%Opaque{etf: etf}), do: :erlang.binary_to_term(etf, [:safe])
  defp unwrap([h | t]), do: [unwrap(h) | unwrap(t)]

  defp unwrap(t) when is_tuple(t),
    do: t |> Tuple.to_list() |> Enum.map(&unwrap/1) |> List.to_tuple()

  defp unwrap(t) when is_map(t) and not is_struct(t),
    do: Map.new(t, fn {k, v} -> {unwrap(k), unwrap(v)} end)

  defp unwrap(t), do: t
end
