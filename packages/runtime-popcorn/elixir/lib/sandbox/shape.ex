defmodule Sandbox.Shape do
  @moduledoc """
  Result shapes: which parts of a call's result are transferred to the
  grader (`:value`), kept in the student VM (`:handle`) or dropped (`:ignore`).

    * `{s1, s2, ...}` applies to a tuple of the same size, element by element,
    * `%{key => s}` applies to the listed keys of a map or struct (other keys are dropped),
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
    do: Enum.all?(shape, fn {_key, s} -> valid?(s) end)

  def valid?(_), do: false

  @doc false
  def validate!(shape) do
    if valid?(shape), do: shape, else: raise(ArgumentError, "invalid shape: #{inspect(shape)}")
  end
end
