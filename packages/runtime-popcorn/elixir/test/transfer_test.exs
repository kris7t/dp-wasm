defmodule DpPopcorn.TransferTest do
  use ExUnit.Case, async: true
  use ExUnitProperties

  alias DpPopcorn.Transfer
  alias Grader.{Handle, Shape, Term, UnknownAtom}

  @owner 1

  # Include the protocol tags as ordinary data. Use a fixed set of atoms so
  # generating a large number of examples never grows the VM's atom table.
  defp data do
    leaf =
      one_of([
        integer(),
        float(),
        binary(),
        bitstring(),
        member_of([nil, true, false, :ok, :error, :"$a", :"$h", :"$s", :π]),
        member_of([-Integer.pow(2, 64), Integer.pow(2, 2048)]),
        member_of([
          1..5//2,
          ~D[2024-02-29],
          ~T[10:20:30],
          ~N[2025-01-02 03:04:05],
          ~U[2025-01-02 03:04:05Z]
        ])
      ])

    tree(leaf, fn child ->
      one_of([
        {child, child},
        list_of(child, max_length: 5),
        map({child, binary()}, fn {head, tail} -> [head | tail] end),
        map_of(child, child, max_length: 4),
        map(list_of(child, max_length: 4), &MapSet.new/1)
      ])
    end)
    # Keep the round-trip samples small even on long runs. Separate tests
    # exercise the decoder's depth and term-count boundaries.
    |> scale(&min(&1, 100))
  end

  defp decode(value, shape) do
    Term.decode(:erlang.term_to_binary({:ok, value}), @owner, shape)
  end

  # Construct the input and its expected projection along with the shape.
  # Resolving the returned handles should recover every selected field.
  defp projection do
    leaf =
      gen all(shape <- member_of([:value, :handle, :ignore]), value <- resize(data(), 6)) do
        {shape, value, if(shape == :ignore, do: nil, else: value)}
      end

    tree(leaf, fn child ->
      one_of([
        map(child, fn {s, v, p} -> {[s], [v], [p]} end),
        map(child, fn {s, v, p} -> {%{keep: s}, %{keep: v, drop: 42}, %{keep: p}} end),
        map({child, child}, fn {{s, v, p}, {t, w, q}} -> {{s, t}, {v, w}, {p, q}} end)
      ])
    end)
  end

  property "nested shapes agree on which fields survive transfer" do
    check all({shape, input, expected} <- projection()) do
      assert Shape.valid?(shape)
      {encoded, table} = Transfer.shape(input, shape, Transfer.new_table())
      assert {:ok, {:ok, result}} = decode(encoded, shape)
      assert Transfer.resolve(result, table) === expected
    end
  end

  property "transferred data round-trips exactly, including marker-shaped tuples" do
    check all(value <- data(), id <- positive_integer()) do
      original = {value, {:"$h", id}, {:"$s", id}, {:"$a", "nil"}}
      assert {:ok, {:ok, restored}} = decode(Transfer.encode(original), :value)
      assert restored === original
    end
  end

  property "map projections and list shapes keep only requested values and issue distinct handles" do
    check all(key <- data(), rows <- list_of({data(), data(), data()}, max_length: 8)) do
      shape = %{key => [{:value, :handle, :ignore}]}
      assert Shape.valid?(shape)
      source = %{key => rows, :extra => :discard}
      {encoded, table} = Transfer.shape(source, shape, Transfer.new_table())
      assert {:ok, {:ok, %{^key => result} = restored}} = decode(encoded, shape)
      assert map_size(restored) == 1
      assert :ok = Term.check_args!(result, @owner)
      expected = for {a, b, _} <- rows, do: {a, b, nil}
      assert Transfer.resolve(result, table) === expected
      ids = for {_, %Handle{id: id}, nil} <- result, do: id
      assert length(Enum.uniq(ids)) == length(rows)
    end
  end

  property "opaque values can only be passed back in their own test" do
    check all(key <- data(), other <- positive_integer()) do
      original = [self(), make_ref(), &Function.identity/1]
      {encoded, table} = Transfer.value(original, Transfer.new_table())
      assert {:ok, {:ok, handles}} = decode(encoded, :value)
      assert Transfer.resolve(handles, table) === original

      for handle <- handles do
        assert %Handle{owner: @owner} = handle

        for args <- [%{handle => key}, {key, [key | handle]}, [key, %{key => handle}]] do
          assert :ok = Term.check_args!(args, @owner)

          assert_raise ArgumentError, ~r/belongs to another test/, fn ->
            Term.check_args!(args, @owner + other)
          end
        end

        refute Shape.valid?(%{handle => :value})
      end

      assert_raise ArgumentError, ~r/funs can't be passed/, fn ->
        Term.check_args!(%{key => [key | &Function.identity/1]}, @owner)
      end
    end
  end

  property "unknown atom names are preserved without interning them" do
    check all(suffix <- string(:alphanumeric, max_length: 32)) do
      name = "dp_unknown_" <> suffix
      assert {:ok, {:ok, %UnknownAtom{name: ^name}}} = decode({:"$a", name}, :value)
      assert_raise ArgumentError, fn -> String.to_existing_atom(name) end
    end
  end

  property "a valid reply must occupy the entire input" do
    check all(
            value <- data(),
            bytes = :erlang.term_to_binary({:ok, Transfer.encode(value)}),
            offset <- integer(0..(byte_size(bytes) - 1)),
            suffix <- binary(min_length: 1)
          ) do
      prefix = binary_part(bytes, 0, offset)
      assert {:rejected, _} = Term.decode(prefix, @owner, :value)
      assert {:rejected, _} = Term.decode(bytes <> suffix, @owner, :value)
    end
  end

  property "handle, stream and error markers are accepted only in the expected positions" do
    check all(id <- positive_integer(), value <- data()) do
      handle = {:"$h", id}
      stream = {:"$s", id}
      encoded = Transfer.encode(value)
      assert {:ok, {:ok, %Handle{id: ^id}}} = decode(handle, :handle)
      assert {:ok, {:ok, ^id}} = decode(id, :stream_cursor)
      assert {:ok, {:ok, :ok}} = decode({:"$a", "ok"}, :stream_closed)
      assert {:ok, {:ok, [_]}} = decode([encoded], {:stream_item, :value})

      for {reply, expected} <- [
            {handle, {:stream, :value}},
            {stream, :handle},
            {{encoded, [stream]}, :value},
            {{:"$h", -id}, :value},
            {[encoded, encoded], {:stream_item, :value}},
            {[encoded | id], [:value]},
            {handle, :stream_cursor},
            {id, :stream_closed},
            {%{id => encoded, -id => encoded}, %{id => :value}},
            {%{-id => encoded}, %{id => :value}}
          ] do
        assert {:rejected, _} = decode(reply, expected)
      end

      for reason <- [:timeout, :crashed, :protocol_error, :output_limit] do
        bytes = :erlang.term_to_binary({:error, Transfer.encode(reason)})
        assert {:rejected, _} = Term.decode(bytes, @owner, :value)
      end
    end
  end

  test "rejects unsupported structs without affecting subsequent valid replies" do
    invalid = Transfer.encode(%{__struct__: Range, first: 1, last: 2, step: 0})

    assert {:rejected, "the reply contains an unsupported or invalid Range struct"} =
             decode(invalid, :value)

    assert {:rejected, _} = decode([invalid, {:"$s", 1}], :value)
    assert {:ok, {:ok, 42}} = decode(42, :value)
  end

  test "the depth limit includes the reply envelope and the elements of compact byte lists" do
    # The outer reply is at depth 0. Put the final value at depth 10,000.
    nest = fn leaf -> Enum.reduce(1..9_999, leaf, fn _, child -> {child} end) end
    assert {:ok, {:ok, _}} = decode(nest.(1), :value)

    for leaf <- [{1}, [1], [256]] do
      assert {:rejected, detail} = decode(nest.(leaf), :value)
      assert detail =~ "exceeds the transfer limits"
    end
  end

  test "outgoing arguments count the root list and each child at the same depth boundary" do
    nest = fn leaf -> Enum.reduce(1..9_999, leaf, fn _, child -> {child} end) end
    assert :ok = Term.check_args!([nest.(1)], @owner)
    assert :ok = Term.check_args!([nest.(self())], @owner)

    for leaf <- [{1}, [1], %{key: 1}] do
      assert_raise ArgumentError, ~r/exceeds the transfer limits/, fn ->
        Term.check_args!([nest.(leaf)], @owner)
      end
    end
  end

  test "outgoing arguments share one million terms across containers and list tails" do
    # Root list and tail, tuple, map, key and one handle. The inner list
    # contributes its own node, its elements and the improper tail.
    handle = %Handle{owner: @owner, id: 1}
    values = List.duplicate(0, 1_000_000 - 8)
    args = fn tail -> [{%{key: handle}, values ++ tail}] end
    assert :ok = Term.check_args!(args.(:tail), @owner)
    assert :ok = Term.check_args!(args.([]), @owner)

    assert_raise ArgumentError, ~r/exceeds the transfer limits/, fn ->
      Term.check_args!(args.([1]), @owner)
    end
  end

  test "compact byte lists count against the million-term limit by element" do
    # Each STRING_EXT is one list and one term per byte. The reply tuple,
    # its tag and the inner tuple account for three more terms.
    full = List.duplicate(0, 65_535)
    remaining = 1_000_000 - 3 - 15 * 65_536
    payload = fn n -> List.to_tuple([List.duplicate(0, n) | List.duplicate(full, 15)]) end
    assert {:ok, {:ok, _}} = decode(payload.(remaining - 1), :value)
    assert {:rejected, detail} = decode(payload.(remaining), :value)
    assert detail =~ "exceeds the transfer limits"
  end
end
