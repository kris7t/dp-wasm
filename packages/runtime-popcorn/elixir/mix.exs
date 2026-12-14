defmodule DpPopcorn.MixProject do
  use Mix.Project

  # Runs inside Popcorn's Wasm VM: both as the student-side stub (compile,
  # load, call) and as the grader library (`Sandbox`).
  def project do
    [
      app: :dp_popcorn,
      version: "0.1.0",
      elixir: "~> 1.20",
      start_permanent: Mix.env() == :prod,
      deps: deps()
    ]
  end

  def application do
    [mod: {DpPopcorn.Application, []}]
  end

  defp deps do
    [
      # Pinned: the host relies on Popcorn internals (see docs/architecture.md).
      {:popcorn, "== 1.0.2"},
      {:stream_data, "~> 1.1", only: :test}
    ]
  end
end
