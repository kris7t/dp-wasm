defmodule DpPopcorn.Reset do
  @moduledoc """
  Lets a VM run another test: undoes what tests left behind, so that the
  next one finds the VM as it was before them.

    * Processes: the test runs under a group leader of its own, which the
      processes it starts inherit; all of them are killed afterwards (as OTP
      does with an application's processes when it stops). Their ETS tables,
      registered names and links go with them.
    * Modules the test defined at run time (not loaded from the code path)
      are deleted.
    * The application environment is restored.

  Not undone: persistent terms, ETS tables handed to processes that were
  there before, applications started, files written to the in-memory file
  system, and atoms. These only matter to code that keeps state on purpose.
  A reset cleans up after code that is trusted (graders) or honest
  (submissions); nothing stops a submission from keeping state on purpose, or
  from redefining this module.
  """

  defstruct [:leader, :modules, :env]

  @opaque t :: %__MODULE__{leader: pid(), modules: MapSet.t(module()), env: map()}

  @kill_timeout 5_000

  @doc "Records the state to return to, before a test starts."
  @spec scope() :: t()
  def scope do
    gl = Process.group_leader()
    leader = spawn(fn -> forward(gl) end)
    %__MODULE__{leader: leader, modules: loaded_modules(), env: env()}
  end

  @doc "Makes the calling process, and the processes it starts, part of the test."
  @spec enter(t()) :: true
  def enter(%__MODULE__{leader: leader}), do: Process.group_leader(self(), leader)

  @doc "Returns to the state of `scope/0`. `:error` if that failed: discard the VM."
  @spec restore(t()) :: :ok | :error
  def restore(%__MODULE__{} = scope) do
    started =
      for pid <- Process.list(),
          pid != self(),
          Process.info(pid, :group_leader) == {:group_leader, scope.leader},
          do: pid

    with :ok <- kill(started),
         :ok <- kill([scope.leader]) do
      purge(scope.modules)
      restore_env(scope.env)
      :ok
    end
  catch
    _, _ -> :error
  end

  # Passes output on, so that the test's output reaches the VM's as before.
  defp forward(gl) do
    receive do
      {:io_request, _, _, _} = request -> send(gl, request)
      _ -> :ok
    end

    forward(gl)
  end

  defp kill(pids) do
    monitors = for pid <- pids, do: Process.monitor(pid)
    Enum.each(pids, &Process.exit(&1, :kill))
    await_down(monitors, System.monotonic_time(:millisecond) + @kill_timeout)
  end

  defp await_down([], _), do: :ok

  defp await_down([ref | rest], deadline) do
    timeout = max(0, deadline - System.monotonic_time(:millisecond))

    receive do
      {:DOWN, ^ref, :process, _, _} -> await_down(rest, deadline)
    after
      timeout -> :error
    end
  end

  defp loaded_modules, do: MapSet.new(for {mod, _} <- :code.all_loaded(), do: mod)

  # Modules loaded since, from the code path (e.g. the standard library,
  # loaded on first use), are as they would be in a fresh VM; others were
  # defined by the test.
  defp purge(before) do
    for {mod, path} <- :code.all_loaded(),
        not MapSet.member?(before, mod),
        not (is_list(path) and :filelib.is_regular(path)) do
      :code.purge(mod)
      :code.delete(mod)
      :code.purge(mod)
    end
  end

  defp env do
    for {app, _, _} <- Application.loaded_applications(),
        into: %{},
        do: {app, Application.get_all_env(app)}
  end

  defp restore_env(before) do
    for {app, now} <- env() do
      was = Map.get(before, app, [])
      for {key, _} <- now, not Keyword.has_key?(was, key), do: Application.delete_env(app, key)
      for {key, value} <- was, now[key] !== value, do: Application.put_env(app, key, value)
    end
  end
end
