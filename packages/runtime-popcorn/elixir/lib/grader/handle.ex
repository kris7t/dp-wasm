defmodule Grader.Handle do
  @moduledoc """
  A value kept in the student VM: the result (or part of a result) of a call
  made with the `:handle` shape, or a pid, reference, port or
  fun, which can't be transferred.

  Pass it anywhere in the arguments of later calls in the same test, where
  it stands for the kept value. Handles are valid only within their test.
  """
  @enforce_keys [:owner, :id]
  defstruct [:owner, :id]

  @opaque t :: %__MODULE__{owner: pos_integer(), id: pos_integer()}

  defimpl Inspect do
    def inspect(%Grader.Handle{id: id}, _opts), do: "#Grader.Handle<#{id}>"
  end
end
