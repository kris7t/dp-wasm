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
      do: "#Sandbox.UnknownAtom<#{Sandbox.UnknownAtom.literal(name)}>"
  end

  @doc """
  How the atom would be written in Elixir, without creating it: inspecting
  `String.to_atom(name)` would let a student fill the grader VM's atom table.
  """
  @spec literal(String.t()) :: String.t()
  def literal("Elixir." <> alias = name) do
    if alias |> String.split(".") |> Enum.all?(&alias_segment?/1),
      do: alias,
      else: quoted(name)
  end

  def literal(name), do: if(identifier?(name), do: ":" <> name, else: quoted(name))

  defp quoted(name), do: ":" <> Kernel.inspect(name, binaries: :as_strings)

  defp identifier?(<<c, rest::binary>>) when c in ?a..?z or c == ?_, do: identifier_rest?(rest)
  defp identifier?(_), do: false

  defp identifier_rest?(<<>>), do: true
  defp identifier_rest?(<<c>>) when c in [??, ?!], do: true

  defp identifier_rest?(<<c, rest::binary>>)
       when c in ?a..?z or c in ?A..?Z or c in ?0..?9 or c in [?_, ?@],
       do: identifier_rest?(rest)

  defp identifier_rest?(_), do: false

  defp alias_segment?(<<c, rest::binary>>) when c in ?A..?Z, do: alias_rest?(rest)
  defp alias_segment?(_), do: false

  defp alias_rest?(<<>>), do: true

  defp alias_rest?(<<c, rest::binary>>)
       when c in ?a..?z or c in ?A..?Z or c in ?0..?9 or c == ?_,
       do: alias_rest?(rest)

  defp alias_rest?(_), do: false
end
