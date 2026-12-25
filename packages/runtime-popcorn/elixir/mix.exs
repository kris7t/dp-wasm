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
      deps: deps(),
      aliases: ["deps.get": ["deps.get", &patch_deps/1]]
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

  defp elixirc_paths(:test), do: ["lib/shared", "lib/grading", "test/support"]
  defp elixirc_paths(:language), do: ["lib/shared", "lib/language"]
  defp elixirc_paths(_env), do: ["lib/shared", "lib/grading"]

  defp deps do
    [
      # Pinned: the host relies on Popcorn internals (see docs/architecture.md).
      {:popcorn, "== 1.0.2"},
      {:stream_data, "~> 1.1", only: :test},
      # Not on Hex. Patched (see `patch_deps/1`).
      {:elixir_sense,
       github: "elixir-lsp/elixir_sense",
       ref: "42247bf0e29bd770e2ed2bedbb0dc5e2fc442557",
       only: :language}
    ]
  end

  # Applies `patches/<dependency>.patch` to what `mix deps.get` fetched, and
  # has a dependency whose patch changed compiled again.
  defp patch_deps(_args) do
    for patch <- Path.wildcard(Path.expand("patches/*.patch", __DIR__)) do
      name = Path.basename(patch, ".patch")
      dir = Path.join(Mix.Project.deps_path(), name)
      before = git!(dir, ["diff"])
      git!(dir, ["checkout", "--quiet", "--", "."])
      git!(dir, ["apply", patch])

      if git!(dir, ["diff"]) != before do
        Mix.shell().info("Patched #{name}")
        # Of every environment: each is a directory beside this one's.
        builds = Path.join([Path.dirname(Mix.Project.build_path()), "*", "lib", name])
        for build <- Path.wildcard(builds), do: File.rm_rf!(build)
      end
    end
  end

  defp git!(dir, args) do
    case System.cmd("git", args, cd: dir, stderr_to_stdout: true) do
      {output, 0} -> output
      {output, _} -> Mix.raise("git #{Enum.join(args, " ")} failed in #{dir}:\n#{output}")
    end
  end
end
