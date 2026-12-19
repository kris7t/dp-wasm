defmodule DpPopcorn.TestApplication do
  @moduledoc false
  # The entrypoint of the test bundle (`MIX_ENV=test`): the runtime's
  # application, and a server that runs ExUnit files in the VM.
  use Application

  @impl true
  def start(type, args) do
    with {:ok, supervisor} <- DpPopcorn.Application.start(type, args),
         {:ok, _} <- Supervisor.start_child(supervisor, DpPopcorn.TestRunner) do
      {:ok, supervisor}
    end
  end
end
