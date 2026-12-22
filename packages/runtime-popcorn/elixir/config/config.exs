import Config

# Graders may use ExUnit's assertions.
config :popcorn, extra_apps: [:ex_unit]

# The Wasm VM reports a TTY; keep diagnostics free of ANSI escapes.
config :elixir, :ansi_enabled, false

# Hover and completion show the standard library's documentation.
if config_env() == :language, do: config(:popcorn, strip: false)
