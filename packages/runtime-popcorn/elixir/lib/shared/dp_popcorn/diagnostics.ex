defmodule DpPopcorn.Diagnostics do
  @moduledoc false

  alias DpPopcorn.Source

  # Parses a submission, and returns the syntax error and the warnings
  # as diagnostics. Compiling reports an error with these, too, so that the
  # editor's checks, which only parse, and grading say the same.
  def parse(source, file) do
    Code.with_diagnostics(fn ->
      try do
        {:ok, Code.string_to_quoted!(source, file: file, columns: true)}
      rescue
        error in [SyntaxError, TokenMissingError, MismatchedDelimiterError] ->
          {:error, syntax_error(error, file)}
      end
    end)
    |> case do
      {{:ok, quoted}, warnings} -> {:ok, quoted, warnings}
      {{:error, error}, warnings} -> {:error, [error | warnings]}
    end
  end

  # At the delimiter that doesn't match, which the description is about,
  # rather than at the one it should close.
  defp syntax_error(%MismatchedDelimiterError{} = error, file) do
    %{expected_delimiter: expected, opening_delimiter: opening, line: line} = error

    message =
      ~s(#{error.description} \(expected "#{expected}" to close "#{opening}" on line #{line}\))

    error(message, file, {error.end_line, error.end_column})
  end

  defp syntax_error(error, file), do: error(error.description, file, {error.line, error.column})

  # A diagnostic like Elixir's own.
  def error(message, file, position),
    do: %{severity: :error, message: message, file: file, position: position}

  # Diagnostics of a submission for the host (its `CompileDiagnostic`).
  def report(diagnostics, source, file) do
    lines = Source.lines(source)
    path = Path.expand(file)

    for %{severity: severity, message: message} = diagnostic <- diagnostics do
      if diagnostic[:file] == nil or Path.expand(diagnostic.file) == path do
        %{severity: to_string(severity), message: message}
        |> put_position(:from, diagnostic[:position], lines)
        |> put_position(:to, diagnostic[:span], lines)
      else
        # Code can claim to be from another file (`@file`).
        prefix = Enum.join([Path.basename(diagnostic.file) | location(diagnostic)], ":")
        %{severity: to_string(severity), message: "#{prefix}: #{message}"}
      end
    end
  end

  defp put_position(report, key, {line, column}, lines) when line > 0,
    do: Map.put(report, key, Source.position(lines, line, column))

  defp put_position(report, key, line, _lines) when is_integer(line) and line > 0,
    do: Map.put(report, key, %{line: line, column: 0})

  defp put_position(report, _key, _position, _lines), do: report

  # A diagnostic of a grader as a `file:line:column: severity: message` line.
  def format(%{severity: severity, message: message} = diagnostic) do
    file = if diagnostic[:file], do: [Path.basename(diagnostic.file)], else: []
    prefix = Enum.join(file ++ location(diagnostic), ":")
    if prefix == "", do: "#{severity}: #{message}", else: "#{prefix}: #{severity}: #{message}"
  end

  defp location(diagnostic) do
    case diagnostic[:position] do
      {line, column} -> [line, column]
      line when is_integer(line) and line > 0 -> [line]
      _ -> []
    end
  end

  # A failure while compiling (an exception, a throw or an exit) as a
  # diagnostic, whose message says where it happened: the innermost frames in `files`, e.g. the top level of a
  # grader script or a function of an included or compile-only module it
  # called.
  def failure(kind, reason, stacktrace, files) do
    {reason, stacktrace} = Exception.blame(kind, reason, stacktrace)
    by_path = Map.new(files, &{Path.expand(&1), &1})

    frames =
      for {mod, fun, arity, location} <- stacktrace,
          file = frame_file(mod, location, by_path) do
        location = Keyword.put(location, :file, String.to_charlist(file))
        {file, location[:line] || 0, "    " <> format_frame({mod, fun, arity, location})}
      end

    banner = Exception.format_banner(kind, reason, stacktrace)
    texts = for {_, _, text} <- Enum.take(frames, 5), do: text
    {file, line, _} = List.first(frames, {nil, 0, ""})
    error(Enum.join([banner | texts], "\n"), file, line)
  end

  # Which of the files a frame is in, as given: by its location, or else by
  # its module's source, e.g. for a function clause that didn't match, which
  # the emulator may report without a location.
  defp frame_file(mod, location, by_path) do
    path = location[:file] || module_source(mod)
    path && Map.get(by_path, Path.expand(to_string(path)))
  end

  defp module_source(mod) do
    if is_atom(mod) and :code.is_loaded(mod) != false, do: mod.module_info(:compile)[:source]
  end

  # Code at the top level of a module or a file runs in a module the
  # compiler makes up (`:elixir_compiler_1`), as does an anonymous function
  # defined there: named after that top level instead, as Elixir names its
  # own frames `(module)` and `(file)`.
  defp format_frame({mod, fun, _arity, location} = entry) do
    with "elixir_compiler_" <> _ <- Atom.to_string(mod),
         [_, top] <- Regex.run(~r/^-__(MODULE|FILE)__\/\d+-fun-/, Atom.to_string(fun)) do
      Exception.format_file_line(location[:file], location[:line]) <>
        " anonymous fn in (#{String.downcase(top)})"
    else
      _ -> Exception.format_stacktrace_entry(entry)
    end
  end
end
