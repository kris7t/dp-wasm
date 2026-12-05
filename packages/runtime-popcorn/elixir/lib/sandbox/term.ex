defmodule Sandbox.Term do
  @moduledoc false
  # Grader-VM side of the value contract (see DpPopcorn.Transfer).
  #
  # Replies come from student VMs and are decoded as untrusted data: nothing
  # here dispatches on a decoded value (no protocols, no `Map.new` or `Enum`
  # on maps) until it has been checked.

  alias Sandbox.{Handle, Test, UnknownAtom}

  # Data structures from the standard library that replies can contain.
  # Structs whose functions call a module named in a field (`calendar`) are
  # accepted only with the default one.
  @builtin_structs [MapSet, Range, Date, Time, NaiveDateTime, DateTime]
  @calendar_structs [Date, Time, NaiveDateTime, DateTime]

  @allowed_structs {__MODULE__, :allowed_structs}

  @doc """
  Also accepts the structs of `modules` in replies: the grader calls this with
  the modules compiled from an assignment's included files.
  """
  @spec allow_structs([module()]) :: :ok
  def allow_structs(modules) do
    structs = for mod <- modules, function_exported?(mod, :__struct__, 0), do: mod
    :persistent_term.put(@allowed_structs, structs ++ allowed_structs())
  end

  @doc """
  Decodes a reply from the student VM: `{:ok, value}` or `{:error, reason}`,
  where the value or reason is in the transfer encoding. Decoding takes two
  passes:

    1. Checks that the value is in the transfer encoding: every atom wrapped as
       `{:"$a", name}`, handles and streams as `{:"$h", id}` and `{:"$s", id}`,
       and no pids, references, ports or funs. Anything else (and compressed
       ETF, whose decoded size the host can't bound) comes from a forged
       student-side stub.
    2. Restores atoms (unknown ones as `Sandbox.UnknownAtom`), handles and
       streams. A map whose `__struct__` is a known module becomes a struct
       only for the standard data structures above and the structs of the
       assignment's included files, and only with exactly the struct's keys.
       Other structs of known modules are `{:error, {:unsupported_struct,
       name}}`. Maps whose `__struct__` is unknown to the grader stay plain
       maps.
  """
  @spec decode(binary(), Test.t()) ::
          {:ok, {:ok | :error, term()}} | {:error, {:unsupported_struct, String.t()}} | :error
  def decode(<<131, 80, _::binary>>, _test), do: :error

  def decode(etf, %Test{} = test) do
    case :erlang.binary_to_term(etf, [:safe]) do
      {status, value} when status in [:ok, :error] ->
        if valid?(value), do: {:ok, {status, build(value, test)}}, else: :error

      _ ->
        :error
    end
  rescue
    ArgumentError -> :error
  catch
    {__MODULE__, :forged} -> :error
    {__MODULE__, {:unsupported_struct, _} = reason} -> {:error, reason}
  end

  # ---- Pass 1: validation, with primitive operations only ----

  defp valid?({:"$a", name}) when is_binary(name), do: true
  defp valid?({:"$h", id}) when is_integer(id) and id > 0, do: true
  defp valid?({:"$s", id}) when is_integer(id) and id > 0, do: true
  defp valid?([]), do: true
  defp valid?([h | t]), do: valid?(h) and valid?(t)
  defp valid?(t) when is_tuple(t), do: valid_elements?(t, tuple_size(t))
  defp valid?(m) when is_map(m), do: valid_pairs?(:maps.to_list(m))
  defp valid?(x) when is_number(x) or is_bitstring(x), do: true
  # Raw atoms, pids, references, ports and funs.
  defp valid?(_), do: false

  defp valid_elements?(_t, 0), do: true
  defp valid_elements?(t, i), do: valid?(:erlang.element(i, t)) and valid_elements?(t, i - 1)

  defp valid_pairs?([]), do: true
  defp valid_pairs?([{k, v} | rest]), do: valid?(k) and valid?(v) and valid_pairs?(rest)

  # ---- Pass 2: restoring a validated term ----

  defp build({:"$a", name}, _test) do
    :erlang.binary_to_existing_atom(name, :utf8)
  rescue
    ArgumentError -> %UnknownAtom{name: name}
  end

  defp build({:"$h", id}, test), do: %Handle{test: test.id, id: id}
  defp build({:"$s", id}, test), do: Sandbox.remote_stream(test, id)
  defp build([h | t], test), do: [build(h, test) | build(t, test)]

  defp build(t, test) when is_tuple(t),
    do: t |> :erlang.tuple_to_list() |> build_list(test) |> :erlang.list_to_tuple()

  defp build(m, test) when is_map(m) do
    :lists.map(fn {k, v} -> {build(k, test), build(v, test)} end, :maps.to_list(m))
    |> :maps.from_list()
    |> check_struct()
  end

  defp build(x, _test), do: x

  defp build_list(list, test), do: :lists.map(&build(&1, test), list)

  defp check_struct(map) do
    case :maps.find(:__struct__, map) do
      {:ok, mod} when is_atom(mod) ->
        if allowed_struct?(mod, map),
          do: map,
          else: throw({__MODULE__, {:unsupported_struct, inspect(mod)}})

      # No struct, or one the grader doesn't know: a plain map.
      _ ->
        map
    end
  end

  defp allowed_struct?(mod, map) do
    (mod in @builtin_structs or mod in allowed_structs()) and
      Code.ensure_loaded?(mod) and function_exported?(mod, :__struct__, 0) and
      :lists.sort(:maps.keys(map)) == :lists.sort(:maps.keys(mod.__struct__())) and
      (mod not in @calendar_structs or :maps.get(:calendar, map) == Calendar.ISO)
  end

  defp allowed_structs, do: :persistent_term.get(@allowed_structs, [])

  @doc """
  Checks call arguments: handles must belong to `test`, and there must be no
  funs. A fun would run grader code in the student VM, and its code and
  captured variables (e.g. an expected answer) would be the submission's to
  read.
  """
  @spec check_args!(term(), String.t()) :: :ok
  def check_args!(%Handle{test: test}, test), do: :ok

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
