defmodule Sandbox.Handle do
  @moduledoc """
  A value kept in the student VM: the result (or part of a result) of a call
  made with the `:handle` shape, a lazy cursor, or a pid, reference, port or
  fun, which can't be transferred.

  Pass it anywhere in the arguments of later calls in the same test, where
  it stands for the kept value. Handles are valid only within their test.
  """
  @enforce_keys [:test, :id]
  defstruct [:test, :id]

  @type t :: %__MODULE__{test: String.t(), id: pos_integer()}

  defimpl Inspect do
    def inspect(%Sandbox.Handle{id: id}, _opts), do: "#Sandbox.Handle<#{id}>"
  end
end
