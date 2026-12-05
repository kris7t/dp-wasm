# Hidden tests: run on the server only.
import ExUnit.Assertions

for {n, expected} <- [{0, 0}, {1, 1}, {20, 6765}] do
  Sandbox.test("fib(#{n})", fn t ->
    assert {:ok, ^expected, _} = Sandbox.call(t, Solution, :fib, [n])
  end)
end

Sandbox.test("fib(90) is fast", [max_score: 2, timeout: 500], fn t ->
  assert {:ok, 2_880_067_194_370_816_120, _} = Sandbox.call(t, Solution, :fib, [90])
end)

Sandbox.test("fib(-1) raises ArgumentError", fn t ->
  case Sandbox.call(t, Solution, :fib, [-1]) do
    {:error, {:raise, "ArgumentError", _}, _} -> :pass
    other -> {:fail, "expected an ArgumentError, got #{inspect(other)}"}
  end
end)

# Funs defined here can be passed to the student VM.
Sandbox.test("apply_twice", fn t ->
  assert {:ok, 18, _} = Sandbox.call(t, Solution, :apply_twice, [fn x -> x * 3 end, 2])
end)

# Interactive: all calls of one test reach the same VM.
Sandbox.test("counter keeps state across calls", [max_score: 2], fn t ->
  {:ok, pid, _} = Sandbox.call(t, Solution, :counter, [])
  results = for _ <- 1..3, do: Sandbox.call(t, Solution, :increment, [pid])

  case Enum.map(results, &elem(&1, 1)) do
    [1, 2, 3] -> :pass
    [1 | _] -> {:score, 1, "the count is not kept"}
    _ -> {:fail, "got #{inspect(results)}"}
  end
end)
