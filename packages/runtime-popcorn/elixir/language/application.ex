defmodule DpPopcorn.Language.Application do
  @moduledoc false
  # The entrypoint of the language bundle (`MIX_ENV=language`).
  use Application

  @impl true
  def start(_type, _args) do
    # ElixirSense logs what it can't analyse, which half-written code often is.
    Application.put_env(:elixir_sense, :logging_enabled, false)

    Supervisor.start_link([DpPopcorn.Language.Server],
      strategy: :one_for_one,
      name: DpPopcorn.Supervisor
    )
  end
end
