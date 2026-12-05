defmodule Sandbox.Term do
  @moduledoc false
  # Grader-VM side of the value contract (see DpPopcorn.Transfer).

  alias Sandbox.{Handle, Test, UnknownAtom}

  @doc """
  Decodes a reply from the student VM. `[:safe]` refuses atoms unknown to
  this VM; genuine atoms arrive wrapped and are restored here, unknown ones
  as `Sandbox.UnknownAtom`. Raw pids, references, ports or funs can only come
  from a forged stub and are rejected.
  """
  @spec decode(binary(), Test.t() | nil) :: {:ok, term()} | :error
  def decode(etf, test) do
    {:ok, etf |> :erlang.binary_to_term([:safe]) |> restore(test)}
  rescue
    ArgumentError -> :error
  catch
    :forged -> :error
  end

  defp restore({:"$a", name}, _test) when is_binary(name) do
    String.to_existing_atom(name)
  rescue
    ArgumentError -> %UnknownAtom{name: name}
  end

  defp restore({:"$h", id}, test) when is_integer(id),
    do: %Handle{test: test && test.id, id: id}

  defp restore({:"$s", id}, %Test{} = test) when is_integer(id) and id > 0,
    do: Sandbox.remote_stream(test, id)

  defp restore({:"$s", _}, _test), do: throw(:forged)

  defp restore([h | t], test), do: [restore(h, test) | restore(t, test)]

  defp restore(t, test) when is_tuple(t),
    do: t |> Tuple.to_list() |> Enum.map(&restore(&1, test)) |> List.to_tuple()

  defp restore(t, test) when is_map(t),
    do: Map.new(t, fn {k, v} -> {restore(k, test), restore(v, test)} end)

  defp restore(t, _test) when is_pid(t) or is_reference(t) or is_port(t) or is_function(t),
    do: throw(:forged)

  defp restore(t, _test), do: t

  @doc "Checks that the handles in call arguments belong to `test`."
  @spec check_handles!(term(), String.t()) :: :ok
  def check_handles!(%Handle{test: test}, test), do: :ok

  def check_handles!(%Handle{} = handle, _test),
    do: raise(ArgumentError, "#{inspect(handle)} belongs to another test")

  def check_handles!([h | t], test) do
    check_handles!(h, test)
    check_handles!(t, test)
  end

  def check_handles!(t, test) when is_tuple(t), do: check_handles!(Tuple.to_list(t), test)

  def check_handles!(t, test) when is_map(t),
    do: check_handles!(Map.to_list(t), test)

  def check_handles!(_t, _test), do: :ok
end
