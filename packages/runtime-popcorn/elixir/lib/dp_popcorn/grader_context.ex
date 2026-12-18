defmodule DpPopcorn.GraderContext do
  @moduledoc false

  # The runner owns this table. One test is open in a grader VM at a time.
  def init, do: :ets.new(__MODULE__, [:named_table, :public, read_concurrency: true])

  def enter(leader, run, runner, token) do
    Process.group_leader(self(), leader)
    owner = System.unique_integer([:positive])
    :ets.insert(__MODULE__, {:test, leader, self(), run, owner, runner, token, :default})
  end

  def leave(leader, pid, run),
    do: :ets.match_delete(__MODULE__, {:test, leader, pid, run, :_, :_, :_, :_})

  def current! do
    {:test, _, _, run, owner, _, _, _} = context!()
    {run, owner}
  end

  def active?, do: context() != nil

  def token! do
    {:test, _, _, _, _, _, token, _} = context!()
    token
  end

  def set_feedback(feedback), do: :ets.update_element(__MODULE__, :test, {8, feedback})

  def fallback_feedback do
    case context() do
      {:test, _, _, _, _, _, _, feedback} -> feedback
      nil -> :default
    end
  end

  @assertion_diagnostic {__MODULE__, :assertion_diagnostic}

  def assertion_diagnostic, do: Process.get(@assertion_diagnostic)

  def with_assertion_diagnostic(diagnostic, action) do
    previous = Process.put(@assertion_diagnostic, diagnostic)

    try do
      action.()
    after
      if previous == nil do
        Process.delete(@assertion_diagnostic)
      else
        Process.put(@assertion_diagnostic, previous)
      end
    end
  end

  def report(result) do
    {:test, _, _, _, _, runner, token, _} = context!()
    send(runner, {:grader_verdict, token, self(), result})
    :ok
  end

  def finish(result) do
    {:test, _, pid, _, _, runner, token, _} =
      context() ||
        raise ArgumentError, "a verdict requires a process belonging to an open Grader.test"

    if pid == self() do
      # Unwind the test's own process, including its after blocks.
      throw({__MODULE__, token, result})
    else
      # A child cannot throw into its parent. Report the verdict to the
      # runner and wait for it to stop the test. In particular a linked
      # task must not exit before the runner has received its verdict.
      ref = Process.monitor(runner)
      send(runner, {:grader_verdict, token, self(), result})

      receive do
        {:DOWN, ^ref, :process, ^runner, _} -> exit(:normal)
      end
    end
  end

  defp context!, do: context() || no_test!()

  defp context do
    lookup =
      if :ets.whereis(__MODULE__) == :undefined, do: [], else: :ets.lookup(__MODULE__, :test)

    case lookup do
      [{:test, leader, pid, _, _, _, _, _} = test] ->
        # An existing Task.Supervisor starts tasks under its own group leader.
        # Elixir records the initiating process in those tasks' caller chain.
        if self() == pid or Process.group_leader() == leader or
             pid in Process.get(:"$callers", []) do
          test
        end

      [] ->
        nil
    end
  end

  defp no_test! do
    if Grader.Plan.compiling?() do
      raise ArgumentError,
            "a grader script's top level runs when the grader is compiled, without a " <>
              "submission; use Grader.test to define tests, and call the student VM " <>
              "in their bodies"
    end

    raise ArgumentError, "student calls require a process belonging to an open Grader.test"
  end
end
