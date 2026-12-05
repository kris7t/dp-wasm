defmodule DpPopcorn.Transfer do
  @moduledoc """
  Student-VM side of the value contract: applies result shapes, keeps values
  in the session's handle table, and encodes transferred values so that the
  grader can always decode them with `[:safe]`:

    * every atom becomes `{:"$a", name}`; the grader restores atoms it
      knows and represents the others as `Sandbox.UnknownAtom`,
    * pids, references, ports and funs are kept and become handles,
    * a handle is `{:"$h", id}`,
    * a stream source is `{:"$s", id}`.

  Since every genuine atom is wrapped, the markers can't be confused with data.
  """

  alias DpPopcorn.Cursor

  @type table :: %{next: pos_integer(), values: %{pos_integer() => term()}}

  @spec new_table() :: table()
  def new_table, do: %{next: 1, values: %{}}

  @doc "Keeps `value` in the table; returns its handle marker."
  @spec keep(term(), table()) :: {{:"$h", pos_integer()}, table()}
  def keep(value, %{next: id, values: values}) do
    {{:"$h", id}, %{next: id + 1, values: Map.put(values, id, value)}}
  end

  @doc "Looks up a kept value; throws `{:invalid_handle, id}`."
  @spec lookup(table(), term()) :: term()
  def lookup(%{values: values}, id) do
    case Map.fetch(values, id) do
      {:ok, value} -> value
      :error -> throw({__MODULE__, {:invalid_handle, id}})
    end
  end

  @spec replace(table(), pos_integer(), term()) :: table()
  def replace(table, id, value), do: %{table | values: Map.put(table.values, id, value)}

  @doc "Removes an active cursor so a failing operation cannot resume it twice."
  def take_cursor(%{values: values} = table, id) do
    case Map.pop(values, id) do
      {%Cursor{} = cursor, rest} -> {cursor, %{table | values: rest}}
      _ -> {nil, table}
    end
  end

  @doc """
  Replaces `Sandbox.Handle`s in call arguments with the kept values, and
  `Sandbox.UnknownAtom`s with the atoms they stand for.
  """
  @spec resolve(term(), table()) :: term()
  def resolve(%{__struct__: Sandbox.Handle, id: id}, table), do: lookup(table, id)
  def resolve(%{__struct__: Sandbox.UnknownAtom, name: name}, _table), do: String.to_atom(name)
  def resolve([h | t], table), do: [resolve(h, table) | resolve(t, table)]

  def resolve(t, table) when is_tuple(t),
    do: t |> Tuple.to_list() |> Enum.map(&resolve(&1, table)) |> List.to_tuple()

  # Maps are traversed as maps, also when they are structs.
  def resolve(t, table) when is_map(t),
    do:
      :maps.from_list(for {k, v} <- :maps.to_list(t), do: {resolve(k, table), resolve(v, table)})

  def resolve(t, _table), do: t

  @doc "Applies a shape to a result; throws `{:shape_mismatch, preview}`."
  @spec shape(term(), term(), table()) :: {term(), table()}
  def shape(value, :value, table), do: value(value, table)
  def shape(value, :handle, table), do: keep(value, table)
  def shape(_value, :ignore, table), do: value(nil, table)

  def shape(value, {:stream, element}, table) do
    if Enumerable.impl_for(value) == nil or (is_function(value) and not is_function(value, 2)) do
      mismatch(value)
    else
      {{:"$h", id}, table} = keep({:stream_source, value, element}, table)
      {{:"$s", id}, table}
    end
  end

  def shape(value, [element], table) when is_list(value) do
    if proper_list?(value),
      do: Enum.map_reduce(value, table, &shape(&1, element, &2)),
      else: mismatch(value)
  end

  def shape(value, shape, table)
      when is_tuple(shape) and is_tuple(value) and tuple_size(shape) == tuple_size(value) do
    {items, table} =
      [Tuple.to_list(value), Tuple.to_list(shape)]
      |> Enum.zip()
      |> Enum.map_reduce(table, fn {v, s}, table -> shape(v, s, table) end)

    {List.to_tuple(items), table}
  end

  def shape(value, shape, table) when is_map(shape) and not is_struct(shape) and is_map(value) do
    {pairs, table} =
      Enum.map_reduce(shape, table, fn {key, key_shape}, table ->
        case Map.fetch(value, key) do
          {:ok, v} ->
            {k, table} = value(key, table)
            {v, table} = shape(v, key_shape, table)
            {{k, v}, table}

          :error ->
            mismatch(value)
        end
      end)

    {Map.new(pairs), table}
  end

  def shape(value, _shape, _table), do: mismatch(value)

  @doc "Encodes a value for transfer, keeping non-data parts as handles."
  @spec value(term(), table()) :: {term(), table()}
  def value(a, table) when is_atom(a), do: {{:"$a", Atom.to_string(a)}, table}

  def value(v, table) when is_pid(v) or is_reference(v) or is_port(v) or is_function(v),
    do: keep(v, table)

  def value([h | t], table) do
    {h, table} = value(h, table)
    {t, table} = value(t, table)
    {[h | t], table}
  end

  def value(t, table) when is_tuple(t) do
    {items, table} = t |> Tuple.to_list() |> Enum.map_reduce(table, &value/2)
    {List.to_tuple(items), table}
  end

  def value(m, table) when is_map(m) do
    {pairs, table} =
      Enum.map_reduce(:maps.to_list(m), table, fn {k, v}, table ->
        {k, table} = value(k, table)
        {v, table} = value(v, table)
        {{k, v}, table}
      end)

    {Map.new(pairs), table}
  end

  def value(other, table), do: {other, table}

  @doc "Encodes data that contains no pids, references, ports or funs."
  @spec encode(term()) :: term()
  def encode(term) do
    {encoded, _} = value(term, new_table())
    encoded
  end

  defp mismatch(value) do
    throw({__MODULE__, {:shape_mismatch, inspect(value, limit: 5, printable_limit: 200)}})
  end

  defp proper_list?([]), do: true
  defp proper_list?([_ | t]), do: proper_list?(t)
  defp proper_list?(_), do: false
end
