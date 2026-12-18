# Hidden tests: run on the server only.
import ExUnit.Assertions
require Sandbox

# The top level runs once, when the grader is compiled: a test per input,
# each capturing its input and the reference solution's answer.
for n <- [0, 1, 20, 90] do
  expected = FibReference.fib(n)
  # The big one is worth more, and needs a fast solution.
  opts = if n == 90, do: [max_score: 2, timeout: "500ms"], else: []

  Sandbox.test "fib(#{n})", opts do
    FibChecks.check_fib(n, expected)
  end
end

Sandbox.test "fib(-1) raises ArgumentError" do
  case Sandbox.call(Solution.fib(-1)) do
    {:error, {:raise, "ArgumentError", _}} -> :pass
    other -> {:fail, "expected an ArgumentError, got #{inspect(other)}"}
  end
end

Sandbox.test "square_all" do
  assert [1, 4, 9] = Sandbox.call!(Solution.square_all([1, 2, 3]))
end

# Interactive: all calls of one test reach the same VM.
Sandbox.test "counter keeps state across calls", max_score: 2 do
  pid = Sandbox.call!(Solution.counter())
  results = for _ <- 1..3, do: Sandbox.call(Solution.increment(pid))

  case Enum.map(results, &elem(&1, 1)) do
    [1, 2, 3] -> :pass
    [1 | _] -> {:score, 1, "the count is not kept"}
    _ -> {:fail, "got #{inspect(results)}"}
  end
end

# Kept state: the stacks never leave the student VM; only popped values do.
Sandbox.test "stack", max_score: 2 do
  # call! fails the test unless the call succeeds.
  s = Sandbox.call!(Solution.new_stack(), return: :handle)
  s = Sandbox.call!(Solution.push(s, 1), return: :handle)
  s = Sandbox.call!(Solution.push(s, 2), return: :handle)
  assert {2, s} = Sandbox.call!(Solution.pop(s), return: {:value, :handle})
  assert {1, _} = Sandbox.call!(Solution.pop(s), return: {:value, :handle})
end

Sandbox.test "naturals" do
  naturals = Sandbox.call!(Solution.naturals(), return: {:stream, :value})
  assert Enum.take(naturals, 3) == [0, 1, 2]
end
