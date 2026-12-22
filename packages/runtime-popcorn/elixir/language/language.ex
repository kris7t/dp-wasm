defmodule DpPopcorn.Language do
  @moduledoc """
  Language intelligence for the editor: ElixirSense on the source as it is,
  which needn't compile. Lines count from 1; columns from 0, in UTF-16 code
  units, as the editor counts them.
  """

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

  @doc "Compiles the source as grading would, and returns its diagnostics."
  def check(source, file, timeout) do
    # Compiling raises syntax errors, with their position only in the text.
    case Code.string_to_quoted(source, file: file, columns: true) do
      {:error, {meta, message, token}} ->
        position = {meta[:line] || 1, meta[:column] || 1}
        message = syntax_error(message, token)
        [diagnostic(%{message: message, severity: :error, position: position}, source)]

      {:ok, _} ->
        compile(source, file, timeout)
    end
  end

  defp syntax_error({before, rest}, token), do: "#{before}#{token}#{rest}"
  defp syntax_error(message, token), do: "#{message}#{token}"

  defp compile(source, file, timeout) do
    parent = self()
    tag = make_ref()

    {pid, monitor} =
      spawn_monitor(fn -> send(parent, {tag, DpPopcorn.Student.diagnose(source, file)}) end)

    receive do
      {^tag, diagnostics} ->
        Process.demonitor(monitor, [:flush])
        Enum.map(diagnostics, &diagnostic(&1, source))

      {:DOWN, ^monitor, :process, ^pid, reason} ->
        [diagnostic("Compilation failed: #{inspect(reason)}", source)]
    after
      timeout ->
        Process.exit(pid, :kill)
        [diagnostic("Compiling took longer than #{timeout} ms.", source)]
    end
  end

  defp diagnostic(message, source) when is_binary(message),
    do: diagnostic(%{message: message, severity: :error, position: 0}, source)

  defp diagnostic(%{message: message, severity: severity} = diagnostic, source) do
    from = start(diagnostic[:position], source)
    to = finish(diagnostic[:span], from, source)
    %{severity: to_string(severity), message: message, from: from, to: to}
  end

  defp start({line, column}, source) when line > 0, do: position(source, line, column)
  defp start(line, _source) when is_integer(line) and line > 0, do: %{line: line, column: 0}
  defp start(_, _source), do: %{line: 1, column: 0}

  # Without a span, the editor marks the rest of the line, or the word there.
  defp finish({line, column}, _from, source), do: position(source, line, column)
  defp finish(_, _from, _source), do: nil

  defp text(doc) when is_binary(doc), do: doc
  defp text(_), do: ""

  # Elixir's columns count from 1, in graphemes.

  defp graphemes(source, line, column) do
    prefix = source |> line(line) |> utf16() |> binary_part_max(column * 2)
    String.length(:unicode.characters_to_binary(prefix, {:utf16, :little})) + 1
  end

  defp position(source, line, column) do
    prefix = source |> line(line) |> String.slice(0, max(column - 1, 0))
    %{line: line, column: div(byte_size(utf16(prefix)), 2)}
  end

  defp line(source, line), do: source |> String.split("\n") |> Enum.at(line - 1, "")
  defp utf16(text), do: :unicode.characters_to_binary(text, :utf8, {:utf16, :little})
  defp binary_part_max(binary, size), do: binary_part(binary, 0, min(size, byte_size(binary)))
end
