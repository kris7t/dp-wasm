# Hidden tests: run on the server only.
import ExUnit.Assertions
require Sandbox

for n <- [0, 1, 20], do: FibChecks.fib_test(n)
FibChecks.fib_test(90, max_score: 2, timeout: "500ms")

Sandbox.test "fib(-1) raises ArgumentError" do
  t ->
    case Sandbox.call(t, Solution, :fib, [-1]) do
      {:error, {:raise, "ArgumentError", _}} -> :pass
      other -> {:fail, "expected an ArgumentError, got #{inspect(other)}"}
    end
end

# Funs defined here can be passed to the student VM.
Sandbox.test "apply_twice" do
  t -> assert {:ok, 18} = Sandbox.call(t, Solution, :apply_twice, [fn x -> x * 3 end, 2])
end

# Interactive: all calls of one test reach the same VM.
Sandbox.test "counter keeps state across calls", max_score: 2 do
  t ->
    {:ok, pid} = Sandbox.call(t, Solution, :counter, [])
    results = for _ <- 1..3, do: Sandbox.call(t, Solution, :increment, [pid])

    case Enum.map(results, &elem(&1, 1)) do
      [1, 2, 3] -> :pass
      [1 | _] -> {:score, 1, "the count is not kept"}
      _ -> {:fail, "got #{inspect(results)}"}
    end
end

# Kept state: the stacks never leave the student VM; only popped values do.
Sandbox.test "stack", max_score: 2 do
  t ->
    {:ok, s} = Sandbox.call(t, Solution, :new_stack, [], return: :handle)
    {:ok, s} = Sandbox.call(t, Solution, :push, [s, 1], return: :handle)
    {:ok, s} = Sandbox.call(t, Solution, :push, [s, 2], return: :handle)
    assert {:ok, {2, s}} = Sandbox.call(t, Solution, :pop, [s], return: {:value, :handle})
    assert {:ok, {1, _}} = Sandbox.call(t, Solution, :pop, [s], return: {:value, :handle})
end

Sandbox.test "naturals" do
  t ->
    {:ok, naturals} = Sandbox.call(t, Solution, :naturals, [], return: {:stream, :value})
    assert Enum.take(naturals, 3) == [0, 1, 2]
end
