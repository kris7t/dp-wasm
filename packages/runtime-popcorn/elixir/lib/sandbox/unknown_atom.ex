defmodule Sandbox.UnknownAtom do
  @moduledoc """
  An atom from the student VM that doesn't exist in the grader VM. A grader
  can only expect atoms it mentions itself, so such an atom is never a
  correct answer; it is kept as its name so that it can still be shown in
  feedback, or passed back to the student VM in a later call.
  """
  @enforce_keys [:name]
  defstruct [:name]

  @type t :: %__MODULE__{name: String.t()}

  defimpl Inspect do
    def inspect(%Sandbox.UnknownAtom{name: name}, _opts),
      do: "#Sandbox.UnknownAtom<#{Kernel.inspect(String.to_atom(name))}>"
  end
end
