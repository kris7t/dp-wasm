defmodule DpPopcorn.Language do
  @moduledoc """
  Language intelligence for the editor: ElixirSense on the source as it is,
  which needn't compile. Positions are the host's (see `DpPopcorn.Source`).
  """

  alias DpPopcorn.{Diagnostics, Source}
  alias ElixirSense.Providers.Completion.Suggestion
  alias ElixirSense.Providers.Hover.Docs
  alias ElixirSense.Providers.SignatureHelp.Signature

  @max_completions 200

  def complete(source, line, column) do
    Suggestion.suggestions(source, line, graphemes(source, line, column))
    |> Enum.map(&completion/1)
    |> Enum.reject(&is_nil/1)
    |> Enum.uniq_by(&{&1.label, &1.kind, &1.detail})
    |> Enum.take(@max_completions)
  end

  defp completion(%{type: type, name: name} = item) when type in [:function, :macro] do
    %{
      label: name,
      kind: Atom.to_string(type),
      detail: "#{item.origin}.#{name}(#{item.args})",
      doc: text(item[:summary])
    }
  end

  defp completion(%{type: :module, name: name} = item),
    do: %{label: name, kind: "module", detail: "", doc: text(item[:summary])}

  defp completion(%{type: :attribute, name: name}),
    do: %{label: name, kind: "attribute", detail: "", doc: ""}

  defp completion(%{type: type, name: name}) when type in [:variable, :field, :keyword],
    do: %{label: to_string(name), kind: Atom.to_string(type), detail: "", doc: ""}

  defp completion(_), do: nil

  def hover(source, line, column) do
    case Docs.docs(source, line, graphemes(source, line, column)) do
      nil ->
        nil

      %{docs: docs, range: %{begin: {from_line, from}, end: {to_line, to}}} ->
        %{
          from: position(source, from_line, from),
          to: position(source, to_line, to),
          items: Enum.map(docs, &hover_item/1)
        }
    end
  end

  defp hover_item(%{kind: kind, module: module, function: function, args: args} = doc) do
    %{
      title: "#{inspect(module)}.#{function}(#{Enum.join(args, ", ")})",
      specs: Enum.map(doc[:specs] || [], &to_string/1),
      kind: to_string(kind),
      doc: text(doc[:docs])
    }
  end

  defp hover_item(%{kind: kind} = doc) do
    title =
      case doc do
        %{module: module} -> inspect(module)
        %{name: name} -> to_string(name)
        _ -> to_string(kind)
      end

    %{title: title, specs: [], kind: to_string(kind), doc: text(doc[:docs])}
  end

  def signature(source, line, column) do
    with %{active_param: active, signatures: signatures} <-
           Signature.signature(source, line, graphemes(source, line, column)),
         # ElixirSense takes operators, `=` included, for calls.
         [_ | _] = signatures <- Enum.filter(signatures, &(to_string(&1.name) =~ ~r/^[\p{L}_]/u)) do
      %{
        active: active,
        signatures:
          for(
            s <- signatures,
            do: %{name: to_string(s.name), params: s.params, doc: text(s[:documentation])}
          )
      }
    else
      _ -> nil
    end
  end

  def format(source), do: IO.iodata_to_binary([Code.format_string!(source), ?\n])

  @doc """
  Parses the source, as compiling it for grading does first, and returns the
  diagnostics. Compiling would run the student's code, at each change.
  """
  def check(source, file) do
    diagnostics =
      case Diagnostics.parse(source, file) do
        {:ok, _quoted, warnings} -> warnings
        {:error, diagnostics} -> diagnostics
      end

    # Without an end, the editor marks the rest of the line, or the word there.
    for report <- Diagnostics.report(diagnostics, source, file),
        do: Map.merge(%{from: %{line: 1, column: 0}, to: nil}, report)
  end

  defp text(doc) when is_binary(doc), do: doc
  defp text(_), do: ""

  defp graphemes(source, line, column),
    do: source |> Source.lines() |> Source.elixir_column(line, column)

  defp position(source, line, column),
    do: source |> Source.lines() |> Source.position(line, column)
end
