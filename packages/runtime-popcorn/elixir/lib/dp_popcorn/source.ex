defmodule DpPopcorn.Source do
  @moduledoc """
  Positions in source text. The host's lines count from 1 and columns from 0,
  in UTF-16 code units, as the editor counts them. Elixir's columns count
  from 1, in graphemes.
  """

  @doc "The source's lines, for the functions below."
  def lines(source), do: source |> String.split("\n") |> List.to_tuple()

  @doc "The host's position for Elixir's."
  def position(lines, line, column) do
    prefix = lines |> line(line) |> String.slice(0, max(column - 1, 0))
    %{line: line, column: div(byte_size(utf16(prefix)), 2)}
  end

  @doc "Elixir's column for the host's."
  def elixir_column(lines, line, column) do
    text = lines |> line(line) |> utf16()
    prefix = binary_part(text, 0, min(column * 2, byte_size(text)))
    String.length(:unicode.characters_to_binary(prefix, {:utf16, :little})) + 1
  end

  defp line(lines, line) when line in 1..tuple_size(lines)//1, do: elem(lines, line - 1)
  defp line(_lines, _line), do: ""

  defp utf16(text), do: :unicode.characters_to_binary(text, :utf8, {:utf16, :little})
end
