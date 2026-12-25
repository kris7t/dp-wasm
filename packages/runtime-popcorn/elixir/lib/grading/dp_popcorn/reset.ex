defmodule DpPopcorn.Reset do
  @moduledoc """
  Lets a VM run another test: undoes what tests left behind, so that the
  next one finds the VM as it was before them.

    * Applications: those the test started are stopped, newest first, and
      those it loaded are unloaded. An application's processes have its
      application master as their group leader, not the test's, so only
      stopping it ends them.
    * Processes: the test runs under a group leader of its own, which the
      processes it starts inherit; all of them are killed afterwards (as OTP
      does with an application's processes when it stops). Their ETS tables,
      registered names and links go with them.
    * Modules the test defined at run time (not loaded from the code path)
      are deleted.
    * The application environment is restored.

  Not undone: persistent terms, ETS tables handed to processes that were
  there before, files written to the in-memory file system, and atoms. These
  only matter to code that keeps state on purpose.
  A reset cleans up after code that is trusted (graders) or honest
  (submissions); nothing stops a submission from keeping state on purpose, or
  from redefining this module.
  """

  defstruct [:leader, :modules, :env, :started, :loaded, test_leaders: []]

  @opaque t :: %__MODULE__{
            leader: pid(),
            modules: MapSet.t(module()),
            env: map(),
            started: MapSet.t(atom()),
            loaded: MapSet.t(atom()),
            test_leaders: [pid()]
          }

  @kill_timeout 5_000
  @stop_timeout 5_000

  @doc "Records the state to return to, before a test starts."
  @spec scope() :: t()
  def scope do
    gl = Process.group_leader()
    leader = spawn(fn -> forward(gl) end)

    %__MODULE__{
      leader: leader,
      modules: loaded_modules(),
      env: env(),
      started: started_applications() |> MapSet.new(),
      loaded: loaded_applications() |> MapSet.new()
    }
  end

  @doc "Makes the calling process, and the processes it starts, part of the test."
  @spec enter(t()) :: true
  def enter(%__MODULE__{leader: leader}), do: Process.group_leader(self(), leader)

  @doc "Gives a grader test its own group leader while keeping it in the reset scope."
  @spec test_leader(t()) :: {pid(), t()}
  def test_leader(%__MODULE__{leader: parent} = scope) do
    leader = spawn(fn -> forward(parent) end)
    {leader, %{scope | test_leaders: [leader | scope.test_leaders]}}
  end

  @doc "Returns to the state of `scope/0`. `:error` if that failed: discard the VM."
  @spec restore(t()) :: :ok | :error
  def restore(%__MODULE__{} = scope) do
    # First, while their modules and the processes they may rely on are there.
    with :ok <- stop_applications(scope),
         :ok <- kill(test_processes(scope)),
         :ok <- kill([scope.leader | scope.test_leaders]) do
      purge(scope.modules)
      restore_env(scope.env)
      :ok
    end
  catch
    _, _ -> :error
  end

  defp test_processes(scope) do
    leaders = MapSet.new([scope.leader | scope.test_leaders], &{:group_leader, &1})

    for pid <- Process.list(),
        pid != self(),
        MapSet.member?(leaders, Process.info(pid, :group_leader)),
        do: pid
  end

  # Stops the applications started since `scope`, newest first, and unloads
  # those loaded since. An application's `stop/1` runs in the application
  # controller, which has no timeout: one that hangs fails the reset, and the
  # VM is discarded.
  defp stop_applications(scope) do
    started = Enum.reject(started_applications(), &MapSet.member?(scope.started, &1))
    loaded = Enum.reject(loaded_applications(), &MapSet.member?(scope.loaded, &1))

    # The application controller logs each stop: not the test's output.
    :ok = :logger.add_primary_filter(__MODULE__, {&drop_stop_notice/2, started})

    try do
      {pid, ref} =
        spawn_monitor(fn ->
          for app <- started, do: :ok = stopped(Application.stop(app))
          for app <- loaded, do: :ok = unloaded(Application.unload(app))
        end)

      receive do
        {:DOWN, ^ref, :process, ^pid, :normal} -> :ok
        {:DOWN, ^ref, :process, ^pid, _} -> :error
      after
        @stop_timeout ->
          Process.exit(pid, :kill)
          :error
      end
    after
      :logger.remove_primary_filter(__MODULE__)
    end
  end

  defp drop_stop_notice(
         %{msg: {:report, %{label: {:application_controller, :exit}, report: report}}} = event,
         apps
       ) do
    if report[:exited] == :stopped and report[:application] in apps, do: :stop, else: event
  end

  defp drop_stop_notice(event, _), do: event

  # Stopping an application may have stopped another already.
  defp stopped({:error, {:not_started, _}}), do: :ok
  defp stopped(result), do: result
  defp unloaded({:error, {:not_loaded, _}}), do: :ok
  defp unloaded(result), do: result

  # Newest first.
  defp started_applications, do: for({app, _, _} <- Application.started_applications(), do: app)
  defp loaded_applications, do: for({app, _, _} <- Application.loaded_applications(), do: app)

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

  defp env,
    do: for(app <- loaded_applications(), into: %{}, do: {app, Application.get_all_env(app)})

  defp restore_env(before) do
    for {app, now} <- env() do
      was = Map.get(before, app, [])
      for {key, _} <- now, not Keyword.has_key?(was, key), do: Application.delete_env(app, key)
      for {key, value} <- was, now[key] !== value, do: Application.put_env(app, key, value)
    end
  end
end
