defmodule DpPopcorn.Student do
  @moduledoc """
  Student-VM side: compiles the submission once (in its own VM), loads the
  compiled modules into each test's fresh VM and starts the test's session,
  and passes calls to the session.

  Requests and replies are ETF; replies use `DpPopcorn.Transfer`'s encoding,
  so graders can decode them without creating atoms.
  """

  alias DpPopcorn.{Isolate, Session, Transfer}

  def compile(source, file) do
    {result, _output} =
      Isolate.run(fn ->
        Code.with_diagnostics(fn ->
          try do
            {:ok, Code.compile_string(source, file)}
          rescue
            error -> {:error, Exception.message(error)}
          end
        end)
      end)

    case result do
      {:ok, {{:ok, modules}, diagnostics}} ->
        %{
          ok: true,
          artifact: encode(for {mod, bin} <- modules, do: {mod, bin}),
          info:
            encode(
              Transfer.encode(%{modules: Enum.map(modules, fn {mod, _} -> describe(mod) end)})
            ),
          diagnostics: Enum.map(diagnostics, &format_diagnostic/1)
        }

      {:ok, {{:error, message}, diagnostics}} ->
        errors = for %{severity: :error} = d <- diagnostics, do: format_diagnostic(d)
        %{ok: false, diagnostics: if(errors == [], do: [message], else: errors)}

      {:error, reason} ->
        %{ok: false, diagnostics: ["Compilation failed: #{inspect(reason)}"]}
    end
  end

  @doc "Loads the compiled modules; returns the test's session."
  def load(artifact) do
    {result, _output} =
      Isolate.run(fn ->
        for {mod, bin} <- decode(artifact) do
          {:module, ^mod} = :code.load_binary(mod, ~c"#{mod}", bin)
        end
      end)

    case result do
      {:ok, _} -> {:ok, Session.start()}
      {:error, reason} -> {:error, inspect(reason)}
    end
  end

  @doc "Runs a call, next or fetch request in the session."
  def call(session, payload) do
    {result, output} =
      cond do
        is_nil(session) or not Process.alive?(session) ->
          {{:error, Transfer.encode(:session_lost)}, ""}

        true ->
          Session.request(session, decode(payload))
      end

    %{payload: encode(result), output: output}
  end

  defp describe(mod) do
    functions =
      try do
        mod.__info__(:functions)
      rescue
        _ -> mod.module_info(:exports)
      end

    {inspect(mod), for({name, arity} <- functions, do: {Atom.to_string(name), arity})}
  end

  defp format_diagnostic(%{severity: severity, message: message} = diagnostic) do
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

  defp encode(term), do: term |> :erlang.term_to_binary() |> Base.encode64()
  defp decode(base64), do: base64 |> Base.decode64!() |> :erlang.binary_to_term()
end
