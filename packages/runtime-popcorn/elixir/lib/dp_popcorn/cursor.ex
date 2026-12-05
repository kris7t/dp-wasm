defmodule DpPopcorn.Cursor do
  @moduledoc """
  A lazily enumerated result (`results: :lazy`), kept in the session.
  `pull/2` suspends the enumeration after each element, so infinite streams
  work, and resumes it on the next pull.
  """
  defstruct [:state]

  @type t :: %__MODULE__{state: {:enum, Enumerable.t()} | {:suspended, function()} | :done}

  @spec new(Enumerable.t()) :: t()
  def new(enumerable), do: %__MODULE__{state: {:enum, enumerable}}

  @doc "Takes up to `count` elements; fewer once the enumeration is exhausted."
  @spec pull(t(), non_neg_integer()) :: {list(), t()}
  def pull(%__MODULE__{state: state}, count) do
    {items, state} = pull(state, count, [])
    {items, %__MODULE__{state: state}}
  end

  defp pull(state, 0, acc), do: {Enum.reverse(acc), state}
  defp pull(:done, _count, acc), do: {Enum.reverse(acc), :done}

  defp pull(state, count, acc) do
    case resume(state) do
      {:suspended, item, continuation} ->
        pull({:suspended, continuation}, count - 1, [item | acc])

      {:done, _} ->
        {Enum.reverse(acc), :done}

      {:halted, _} ->
        {Enum.reverse(acc), :done}
    end
  end

  defp resume({:enum, enumerable}),
    do: Enumerable.reduce(enumerable, {:cont, nil}, fn item, _ -> {:suspend, item} end)

  defp resume({:suspended, continuation}), do: continuation.({:cont, nil})
end
