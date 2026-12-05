defmodule DpPopcorn.Cursor do
  @moduledoc false

  alias DpPopcorn.Transfer

  defstruct [:reduce]

  def new(enumerable, shape) do
    reduce = fn acc ->
      Enumerable.reduce(enumerable, acc, fn item, table ->
        {:suspend, Transfer.shape(item, shape, table)}
      end)
    end

    %__MODULE__{reduce: reduce}
  end

  def next(%__MODULE__{reduce: reduce}, table) do
    case reduce.({:cont, table}) do
      {:suspended, {item, table}, continuation} ->
        {[item], %__MODULE__{reduce: continuation}, table}

      {status, table} when status in [:done, :halted] ->
        {[], nil, table}
    end
  end

  def close(%__MODULE__{reduce: reduce}) do
    reduce.({:halt, nil})
    :ok
  end
end
