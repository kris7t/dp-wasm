defmodule DpPopcorn.Application do
  @moduledoc false
  use Application

  @impl true
  def start(_type, _args) do
    Supervisor.start_link([DpPopcorn.Server], strategy: :one_for_one, name: DpPopcorn.Supervisor)
  end
end
