defmodule DpPopcorn.MixProject do
  use Mix.Project

  # Runs inside Popcorn's Wasm VM: both as the student-side stub (compile,
  # load, call) and as the grader library (`Grader`).
  def project do
    [
      app: :dp_popcorn,
      version: "0.1.0",
      elixir: "~> 1.20",
      start_permanent: Mix.env() == :prod,
      elixirc_paths: elixirc_paths(Mix.env()),
      deps: deps()
    ]
  end

  def application do
    [mod: {application(Mix.env()), []}]
  end

  # The test bundle (`npm run build:bundle:test`) also runs ExUnit files in
  # the VM; the production bundle leaves test/support and StreamData out. The
  # language bundle (`npm run build:bundle:language`) answers the editor's
  # requests with ElixirSense, which nothing that grades should depend on.
  defp application(:test), do: DpPopcorn.TestApplication
  defp application(:language), do: DpPopcorn.Language.Application
  defp application(_env), do: DpPopcorn.Application

  defp elixirc_paths(:test), do: ["lib", "test/support"]
  defp elixirc_paths(:language), do: ["lib", "language"]
  defp elixirc_paths(_env), do: ["lib"]

  defp deps do
    [
      # Pinned: the host relies on Popcorn internals (see docs/architecture.md).
      {:popcorn, "== 1.0.2"},
      {:stream_data, "~> 1.1", only: :test},
      # Not on Hex.
      {:elixir_sense,
       github: "elixir-lsp/elixir_sense",
       ref: "42247bf0e29bd770e2ed2bedbb0dc5e2fc442557",
       only: :language}
    ]
  end
end
