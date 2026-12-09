defmodule DpPopcorn.Diagnostics do
  @moduledoc false
  # Compiler diagnostics as `file:line:column: severity: message` lines.

  def format(%{severity: severity, message: message} = diagnostic) do
    location =
      case diagnostic[:position] do
        {line, column} -> "#{line}:#{column}"
        line when is_integer(line) and line > 0 -> "#{line}"
        _ -> nil
      end

    file = diagnostic[:file] && Path.basename(diagnostic.file)
    prefix = [file, location] |> Enum.reject(&is_nil/1) |> Enum.join(":")
    if prefix == "", do: "#{severity}: #{message}", else: "#{prefix}: #{severity}: #{message}"
  end

  # A failure while compiling (an exception, a throw or an exit), and where
  # it happened: the innermost frames in `files`, e.g. the top level of a
  # grader script or a function of an included or compile-only module it
  # called.
  def format_failure(kind, reason, stacktrace, files) do
    {reason, stacktrace} = Exception.blame(kind, reason, stacktrace)
    by_path = Map.new(files, &{Path.expand(&1), &1})

    frames =
      for {mod, fun, arity, location} <- stacktrace,
          file = frame_file(mod, location, by_path) do
        location = Keyword.put(location, :file, String.to_charlist(file))
        "    " <> format_frame({mod, fun, arity, location})
      end

    Enum.join([Exception.format_banner(kind, reason, stacktrace) | Enum.take(frames, 5)], "\n")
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
