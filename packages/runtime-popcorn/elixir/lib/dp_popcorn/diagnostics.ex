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
end
