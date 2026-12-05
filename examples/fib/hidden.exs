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

# Kept state: the stacks never leave the student VM; only popped values do.
Sandbox.test("stack", [max_score: 2], fn t ->
  {:ok, s, _} = Sandbox.call(t, Solution, :new_stack, [], return: :handle)
  {:ok, s, _} = Sandbox.call(t, Solution, :push, [s, 1], return: :handle)
  {:ok, s, _} = Sandbox.call(t, Solution, :push, [s, 2], return: :handle)
  assert {:ok, {2, s}, _} = Sandbox.call(t, Solution, :pop, [s], return: {:value, :handle})
  assert {:ok, {1, _}, _} = Sandbox.call(t, Solution, :pop, [s], return: {:value, :handle})
end)

Sandbox.test("naturals", fn t ->
  assert {:ok, [0, 1, 2], _} = Sandbox.call(t, Solution, :naturals, [], results: {:all, 3})
  {:ok, cursor, _} = Sandbox.call(t, Solution, :naturals, [], results: :lazy)
  assert {:ok, [0, 1], _} = Sandbox.next(t, cursor, 2)
  assert {:ok, [2], _} = Sandbox.next(t, cursor)
end)
