defmodule Sandbox.Test do
  @moduledoc "An open test case: a fresh student VM with the submission loaded."
  @enforce_keys [:id, :name, :max_score]
  defstruct [:id, :name, :max_score]

  @type t :: %__MODULE__{id: String.t(), name: String.t(), max_score: number()}
end
