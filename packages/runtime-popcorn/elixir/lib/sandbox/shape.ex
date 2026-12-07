defmodule Sandbox.Shape do
  @moduledoc """
  Result shapes: which parts of a call's result are transferred to the
  grader (`:value`), kept in the student VM (`:handle`) or dropped (`:ignore`).

    * `{s1, s2, ...}` applies to a tuple of the same size, element by element,
    * `%{key => s}` applies to the listed keys of a map or struct (other keys are dropped).
      The keys must be data that arrives back as it was sent: atoms,
      numbers, binaries, lists, tuples and maps of them, and the structs a
      reply restores (such as `Date`); not other structs (handles included),
      pids, references, ports or funs.
    * `[s]` applies to each element of a list.
    * `{:stream, s}` transfers an enumerable as a lazy stream. It applies `s`
      to each element when the grader enumerates it.
  """

  @type t ::
          :value
          | :handle
          | :ignore
          | {:stream, t()}
          | tuple()
          | %{optional(term()) => t()}
          | [t()]

  @spec valid?(term()) :: boolean()
  def valid?(shape) when shape in [:value, :handle, :ignore], do: true
  def valid?([element]), do: valid?(element)
  def valid?({:stream, element}), do: valid?(element)
  def valid?(shape) when is_tuple(shape), do: shape |> Tuple.to_list() |> Enum.all?(&valid?/1)

  def valid?(shape) when is_map(shape) and not is_struct(shape),
    do: Enum.all?(shape, fn {key, s} -> key?(key) and valid?(s) end)

  def valid?(_), do: false

  # Keys the student VM looks up as they are, and whose transfer encoding the
  # grader restores to the same term, so that the reply's keys are the shape's.
  defp key?(key) when is_atom(key) or is_number(key) or is_bitstring(key), do: true
  defp key?([]), do: true
  defp key?([h | t]), do: key?(h) and key?(t)
  defp key?(key) when is_tuple(key), do: key |> Tuple.to_list() |> Enum.all?(&key?/1)

  defp key?(key) when is_map(key) do
    (not is_struct(key) or Sandbox.Term.restored_struct?(key)) and
      Enum.all?(:maps.to_list(key), fn {k, v} -> key?(k) and key?(v) end)
  end

  defp key?(_), do: false

  @doc false
  def validate!(shape) do
    if valid?(shape), do: shape, else: raise(ArgumentError, "invalid shape: #{inspect(shape)}")
  end
end
