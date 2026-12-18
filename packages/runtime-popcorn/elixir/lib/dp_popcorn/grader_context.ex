defmodule DpPopcorn.GraderContext do
  @moduledoc false

  # The runner owns this table. One test is open in a grader VM at a time.
  def init, do: :ets.new(__MODULE__, [:named_table, :public, read_concurrency: true])

  def enter(leader, run) do
    Process.group_leader(self(), leader)
    owner = System.unique_integer([:positive])
    :ets.insert(__MODULE__, {:test, leader, self(), run, owner})
  end

  def leave(leader, pid, run), do: :ets.match_delete(__MODULE__, {:test, leader, pid, run, :_})

  def current! do
    case :ets.lookup(__MODULE__, :test) do
      [{:test, leader, pid, run, owner}] ->
        # An existing Task.Supervisor starts tasks under its own group leader.
        # Elixir records the initiating process in those tasks' caller chain.
        if self() == pid or Process.group_leader() == leader or
             pid in Process.get(:"$callers", []) do
          {run, owner}
        else
          no_test!()
        end

      [] ->
        no_test!()
    end
  end

  defp no_test! do
    if Sandbox.Plan.compiling?() do
      raise ArgumentError,
            "a grader script's top level runs when the grader is compiled, without a " <>
              "submission; use Sandbox.test to define tests, and call the student VM " <>
              "in their bodies"
    end

    raise ArgumentError, "student calls require a process belonging to an open Sandbox.test"
  end
end
