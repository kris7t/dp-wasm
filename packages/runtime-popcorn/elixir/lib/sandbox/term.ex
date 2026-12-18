defmodule Sandbox.Term do
  @moduledoc false
  # Grader-VM side of the value contract (see DpPopcorn.Transfer).
  #
  # Replies come from student VMs and are decoded as untrusted data: nothing
  # here dispatches on a decoded value (no protocols, no `Map.new` or `Enum`
  # on maps, no calls into struct modules) until it has been checked.

  alias Sandbox.{Handle, Shape, UnknownAtom}

  # Data structures from the standard library that replies can contain, with
  # their keys. Their fields are checked (see `valid_fields?/2`), so that a
  # restored struct is one its module's functions accept.
  @builtin_structs Map.new(
                     [MapSet, Range, Date, Time, NaiveDateTime, DateTime],
                     &{&1, &1.__struct__() |> Map.keys() |> Enum.sort()}
                   )

  @structs {__MODULE__, :structs}
  # The first struct of a reply that the grader doesn't accept, while the
  # rest is restored (see `check_struct/1`).
  @unsupported {__MODULE__, :unsupported}

  # Bounds on a reply, checked on its bytes before it is decoded, so that the
  # work of decoding and restoring it is bounded too: a compact reply could
  # otherwise make the grader build deep or large terms.
  @max_depth 10_000
  @max_terms 1_000_000

  # The atoms of the transfer encoding: every other atom is wrapped.
  @atoms ["ok", "error", "$a", "$h", "$s"]

  @typedoc """
  What a reply is expected to be: the value of a call or fetch with a shape,
  a stream cursor (`stream_open`), the next item of a stream (`stream_next`),
  or the acknowledgement of `stream_close`.
  """
  @type expected :: Shape.t() | :stream_cursor | {:stream_item, Shape.t()} | :stream_closed

  @doc """
  Also accepts the structs of `modules` in replies: the grader calls this with
  the modules its script lists with `Sandbox.transfer_structs/1`, when it is
  loaded. Their keys are read now, so that decoding never calls their code.
  """
  @spec allow_structs([module()]) :: :ok
  def allow_structs(modules) do
    custom = Map.new(modules, &{&1, &1.__struct__() |> Map.keys() |> Enum.sort()})
    :persistent_term.put(@structs, Map.merge(custom, @builtin_structs))
  end

  @doc """
  Decodes a reply from the student VM to a request that expects `expected`:
  `{:ok, value}` or `{:error, reason}`. It takes three steps:

    1. Checks the reply's bytes: uncompressed ETF, consumed exactly, of data
       (no pids, references, ports or funs), with the encoding's atoms only,
       at most `@max_terms` terms, nested at most `@max_depth` deep.
    2. Decodes it with `[:safe, :used]`.
    3. Restores it as `expected` says: a value only where the request's shape
       has `:value` (where it may contain handles), a handle only where it
       has `:handle`, a stream only where it has `{:stream, element}`, with
       the shape of its items. Atoms are restored (unknown ones as
       `Sandbox.UnknownAtom`). A map whose `__struct__` is a known module
       becomes a struct only for the standard data structures above, with
       valid fields, and the structs the grader allows, and only with
       exactly the struct's keys. Other structs of known modules are
       `{:error, {:unsupported_struct, name}}`, once the whole reply has been
       restored: a reply with a forged part is rejected wherever that part
       is. Maps whose `__struct__` is unknown to the grader stay plain maps.
       An error reason must be one the student-side stub reports, with text
       fields: the host reports timeouts and crashes, not the student VM.

  A reply over the limits is `{:rejected, detail}`, saying so; anything else
  comes from a forged student-side stub: `{:rejected, detail}` too.
  """
  @spec decode(binary(), pos_integer(), expected()) ::
          {:ok, {:ok | :error, term()}}
          | {:error, {:unsupported_struct, String.t()}}
          | {:rejected, String.t()}
  def decode(etf, owner, expected) do
    scan!(etf)

    case :erlang.binary_to_term(etf, [:safe, :used]) do
      {{:ok, value}, used} when used == byte_size(etf) ->
        value = reply(value, expected, owner)

        case Process.get(@unsupported) do
          nil -> {:ok, {:ok, value}}
          name -> {:error, {:unsupported_struct, name}}
        end

      {{:error, reason}, used} when used == byte_size(etf) ->
        {:ok, {:error, reason(reason)}}

      _ ->
        rejected()
    end
  rescue
    ArgumentError -> rejected()
  catch
    {__MODULE__, :forged} ->
      rejected()

    {__MODULE__, :too_large} ->
      {:rejected,
       "the reply exceeds the transfer limits (#{@max_terms} terms, " <>
         "nested #{@max_depth} deep)"}
  after
    Process.delete(@unsupported)
  end

  defp forged, do: throw({__MODULE__, :forged})
  defp too_large, do: throw({__MODULE__, :too_large})

  defp rejected,
    do: {:rejected, "not in the transfer encoding, or not a reply to the request"}

  # ---- Step 1: the bytes ----

  defp scan!(<<131, term::binary>>) do
    case scan(term, 0, @max_terms) do
      {<<>>, budget} when budget >= 0 -> :ok
      {<<>>, _budget} -> too_large()
      _ -> forged()
    end
  end

  defp scan!(_), do: forged()

  # Skips a term: returns the bytes after it, and the budget of terms left.
  defp scan(_bin, depth, budget) when depth > @max_depth or budget <= 0, do: too_large()
  # SMALL_INTEGER_EXT, INTEGER_EXT, NEW_FLOAT_EXT
  defp scan(<<97, _, rest::binary>>, _depth, budget), do: {rest, budget - 1}
  defp scan(<<98, _::32, rest::binary>>, _depth, budget), do: {rest, budget - 1}
  defp scan(<<70, _::64, rest::binary>>, _depth, budget), do: {rest, budget - 1}
  # SMALL_BIG_EXT, LARGE_BIG_EXT
  defp scan(<<110, n, _sign, _::binary-size(n), rest::binary>>, _depth, budget),
    do: {rest, budget - 1}

  defp scan(<<111, n::32, _sign, _::binary-size(n), rest::binary>>, _depth, budget),
    do: {rest, budget - 1}

  # BINARY_EXT, BIT_BINARY_EXT
  defp scan(<<109, n::32, _::binary-size(n), rest::binary>>, _depth, budget),
    do: {rest, budget - 1}

  defp scan(<<77, n::32, _bits, _::binary-size(n), rest::binary>>, _depth, budget),
    do: {rest, budget - 1}

  # SMALL_ATOM_UTF8_EXT, ATOM_UTF8_EXT: only the encoding's own atoms
  defp scan(<<119, n, name::binary-size(n), rest::binary>>, _depth, budget)
       when name in @atoms,
       do: {rest, budget - 1}

  defp scan(<<118, n::16, name::binary-size(n), rest::binary>>, _depth, budget)
       when name in @atoms,
       do: {rest, budget - 1}

  # NIL_EXT, and STRING_EXT: a list of `n` small integers, which are nested
  # one level deeper, as in LIST_EXT
  defp scan(<<106, rest::binary>>, _depth, budget), do: {rest, budget - 1}

  defp scan(<<107, n::16, _::binary-size(n), _::binary>>, depth, _budget)
       when n > 0 and depth + 1 > @max_depth,
       do: too_large()

  defp scan(<<107, n::16, _::binary-size(n), rest::binary>>, _depth, budget),
    do: {rest, budget - n - 1}

  # SMALL_TUPLE_EXT, LARGE_TUPLE_EXT, LIST_EXT (elements and tail), MAP_EXT
  defp scan(<<104, n, rest::binary>>, depth, budget),
    do: scan_n(rest, n, depth + 1, budget - 1)

  defp scan(<<105, n::32, rest::binary>>, depth, budget),
    do: scan_n(rest, n, depth + 1, budget - 1)

  defp scan(<<108, n::32, rest::binary>>, depth, budget),
    do: scan_n(rest, n + 1, depth + 1, budget - 1)

  defp scan(<<116, n::32, rest::binary>>, depth, budget),
    do: scan_n(rest, 2 * n, depth + 1, budget - 1)

  # Atoms of other names, pids, ports, references, funs, compressed terms and
  # the atom cache.
  defp scan(_bin, _depth, _budget), do: forged()

  defp scan_n(bin, 0, _depth, budget), do: {bin, budget}

  defp scan_n(bin, n, depth, budget) do
    {rest, budget} = scan(bin, depth, budget)
    scan_n(rest, n - 1, depth, budget)
  end

  # ---- Step 3: restoring a decoded reply ----

  defp reply(id, :stream_cursor, _test) when is_integer(id) and id > 0, do: id
  defp reply(_value, :stream_cursor, _test), do: forged()
  defp reply([], {:stream_item, _shape}, _test), do: []
  defp reply([item], {:stream_item, shape}, test), do: [shaped(item, shape, test)]
  defp reply(_value, {:stream_item, _shape}, _test), do: forged()
  defp reply({:"$a", "ok"}, :stream_closed, _test), do: :ok
  defp reply(_value, :stream_closed, _test), do: forged()
  defp reply(value, shape, test), do: shaped(value, shape, test)

  # As the student-side stub applies a shape (see `DpPopcorn.Transfer.shape/3`).
  defp shaped(value, :value, test), do: value(value, test)
  defp shaped({:"$h", id}, :handle, test) when is_integer(id) and id > 0, do: handle(id, test)
  defp shaped({:"$a", "nil"}, :ignore, _test), do: nil

  defp shaped({:"$s", id}, {:stream, element}, test) when is_integer(id) and id > 0,
    do: Sandbox.remote_stream(test, id, element)

  defp shaped(_value, {:stream, _element}, _test), do: forged()
  defp shaped(list, [element], test) when is_list(list), do: shaped_list(list, element, test)

  defp shaped(tuple, shape, test)
       when is_tuple(shape) and is_tuple(tuple) and tuple_size(tuple) == tuple_size(shape) do
    :lists.zipwith(
      &shaped(&1, &2, test),
      :erlang.tuple_to_list(tuple),
      :erlang.tuple_to_list(shape)
    )
    |> :erlang.list_to_tuple()
  end

  defp shaped(map, shape, test)
       when is_map(shape) and is_map(map) and map_size(map) == map_size(shape) do
    pairs =
      :lists.map(
        fn {k, v} ->
          key = value(k, test)

          case :maps.find(key, shape) do
            {:ok, key_shape} -> {key, shaped(v, key_shape, test)}
            :error -> forged()
          end
        end,
        :maps.to_list(map)
      )

    restored = :maps.from_list(pairs)
    if map_size(restored) == map_size(shape), do: check_struct(restored), else: forged()
  end

  defp shaped(_value, _shape, _test), do: forged()

  defp shaped_list([], _element, _test), do: []

  defp shaped_list([h | t], element, test),
    do: [shaped(h, element, test) | shaped_list(t, element, test)]

  defp shaped_list(_improper, _element, _test), do: forged()

  # A value: data, and handles for what can't be transferred. Raw atoms are
  # only the markers' tags, and streams only where the shape asks for one.
  defp value({:"$a", name}, _test) when is_binary(name) and byte_size(name) <= 1020 do
    # Only the name of an atom: valid UTF-8, of at most 255 characters.
    unless String.valid?(name) and length(String.codepoints(name)) <= 255, do: forged()

    try do
      :erlang.binary_to_existing_atom(name, :utf8)
    rescue
      ArgumentError -> %UnknownAtom{name: name}
    end
  end

  defp value({:"$h", id}, test) when is_integer(id) and id > 0, do: handle(id, test)
  defp value([h | t], test), do: [value(h, test) | value(t, test)]
  defp value([], _test), do: []

  defp value(t, test) when is_tuple(t),
    do: :lists.map(&value(&1, test), :erlang.tuple_to_list(t)) |> :erlang.list_to_tuple()

  defp value(m, test) when is_map(m) do
    :lists.map(fn {k, v} -> {value(k, test), value(v, test)} end, :maps.to_list(m))
    |> :maps.from_list()
    |> check_struct()
  end

  defp value(x, _test) when is_number(x) or is_bitstring(x), do: x
  # Raw atoms, e.g. a stream marker's or a malformed marker's tag.
  defp value(_x, _test), do: forged()

  defp handle(id, owner), do: %Handle{owner: owner, id: id}

  # A struct the grader doesn't accept fails the call, but it may well be the
  # submission's value: it is noted, and the rest of the reply is restored,
  # so that a forged part anywhere in it is still rejected.
  defp check_struct(map) do
    case :maps.find(:__struct__, map) do
      {:ok, mod} when is_atom(mod) ->
        unless allowed_struct?(mod, map) or Process.get(@unsupported) != nil,
          do: Process.put(@unsupported, inspect(mod))

        map

      # No struct, or one the grader doesn't know: a plain map.
      _ ->
        map
    end
  end

  @doc """
  Whether `struct` is one that a reply restores (see `decode/3`), so that it
  arrives back as it was sent.
  """
  @spec restored_struct?(struct()) :: boolean()
  def restored_struct?(%{__struct__: mod} = struct), do: allowed_struct?(mod, struct)

  defp allowed_struct?(mod, map) do
    case :maps.find(mod, structs()) do
      {:ok, keys} -> :lists.sort(:maps.keys(map)) == keys and valid_fields?(mod, map)
      :error -> false
    end
  end

  defp structs, do: :persistent_term.get(@structs, @builtin_structs)

  # Field invariants of the standard data structures: a struct that breaks
  # them would fail in its module's functions, e.g. when an assertion
  # inspects it. Structs with a `calendar` call into it: only the default.
  defp valid_fields?(MapSet, %{map: map}) when is_map(map),
    do: :lists.all(&(&1 == []), :maps.values(map))

  defp valid_fields?(Range, %{first: first, last: last, step: step}),
    do: is_integer(first) and is_integer(last) and is_integer(step) and step != 0

  defp valid_fields?(Date, %{calendar: Calendar.ISO} = date), do: valid_date?(date)
  defp valid_fields?(Time, %{calendar: Calendar.ISO} = time), do: valid_time?(time)

  defp valid_fields?(NaiveDateTime, %{calendar: Calendar.ISO} = datetime),
    do: valid_date?(datetime) and valid_time?(datetime)

  defp valid_fields?(DateTime, %{calendar: Calendar.ISO} = datetime) do
    %{time_zone: zone, zone_abbr: abbr, utc_offset: utc, std_offset: std} = datetime

    valid_date?(datetime) and valid_time?(datetime) and is_binary(zone) and is_binary(abbr) and
      is_integer(utc) and is_integer(std)
  end

  defp valid_fields?(mod, _map) when is_map_key(@builtin_structs, mod), do: false
  # The assignment's own structs: allowed with their keys (see `allow_structs/1`).
  defp valid_fields?(_mod, _map), do: true

  defp valid_date?(%{year: year, month: month, day: day})
       when is_integer(year) and is_integer(month) and is_integer(day),
       do: Calendar.ISO.valid_date?(year, month, day)

  defp valid_date?(_), do: false

  defp valid_time?(%{hour: h, minute: m, second: s, microsecond: {us, precision}})
       when is_integer(h) and is_integer(m) and is_integer(s) and is_integer(us) and
              is_integer(precision),
       do: Calendar.ISO.valid_time?(h, m, s, {us, precision})

  defp valid_time?(_), do: false

  # The reasons the student-side stub reports (see `DpPopcorn.Session`), with
  # their texts made valid UTF-8 for feedback.
  defp reason({{:"$a", "raise"}, exception, message})
       when is_binary(exception) and is_binary(message),
       do: {:raise, text(exception), text(message)}

  defp reason({{:"$a", "throw"}, value}) when is_binary(value), do: {:throw, text(value)}
  defp reason({{:"$a", "exit"}, reason}) when is_binary(reason), do: {:exit, text(reason)}

  defp reason({{:"$a", "shape_mismatch"}, preview}) when is_binary(preview),
    do: {:shape_mismatch, text(preview)}

  defp reason({{:"$a", "invalid_handle"}, id}) when is_integer(id) and id > 0,
    do: {:invalid_handle, id}

  defp reason({:"$a", "session_lost"}), do: :session_lost
  defp reason(_reason), do: forged()

  defp text(binary), do: String.replace_invalid(binary)

  @doc """
  Checks call arguments: handles must have the given `owner`, and there must be no
  funs. A fun would run grader code in the student VM, and its code and
  captured variables (e.g. an expected answer) would be the submission's to
  read.
  """
  @spec check_args!(term(), pos_integer()) :: :ok
  def check_args!(%Handle{owner: owner}, owner), do: :ok

  def check_args!(%Handle{} = handle, _test),
    do: raise(ArgumentError, "#{inspect(handle)} belongs to another test")

  def check_args!(f, _test) when is_function(f),
    do: raise(ArgumentError, "funs can't be passed to the student VM; pass data instead")

  def check_args!([h | t], test) do
    check_args!(h, test)
    check_args!(t, test)
  end

  def check_args!(t, test) when is_tuple(t), do: check_args!(Tuple.to_list(t), test)
  def check_args!(t, test) when is_map(t), do: check_args!(Map.to_list(t), test)
  def check_args!(_t, _test), do: :ok
end
