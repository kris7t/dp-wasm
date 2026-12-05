defmodule Sandbox.Opaque do
  @moduledoc """
  A pid, reference, port or fun received from the student VM.

  Such values refer to things in the student VM; decoded in the grader VM they
  would refer to the grader's own processes or code. They are kept as opaque
  handles instead, which can be passed back to the student VM in later calls
  of the same test (for example, the pid of a server the submission started).
  """
  @enforce_keys [:etf]
  defstruct [:etf]

  @type t :: %__MODULE__{etf: binary()}

  defimpl Inspect do
    def inspect(%Sandbox.Opaque{etf: etf}, _opts) do
      value =
        try do
          Kernel.inspect(:erlang.binary_to_term(etf, [:safe]))
        rescue
          ArgumentError -> "?"
        end

      "#Sandbox.Opaque<#{value}>"
    end
  end
end
