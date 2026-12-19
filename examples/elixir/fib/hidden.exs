# Hidden tests: run on the server only.
use Grader

# The top level runs once, when the grader is compiled: a test per input,
# each capturing its input and the reference solution's answer.
for n <- [0, 1, 20, 90] do
  expected = FibReference.fib(n)
  # The big one is worth more, and needs a fast solution.
  opts = if n == 90, do: [max_score: 2, timeout: "500ms"], else: []

  test "fib(#{n})", opts do
    FibChecks.check_fib(n, expected)
  end
end

test "fib(-1) raises ArgumentError" do
  case student_call(Solution.fib(-1)) do
    {:error, {:raise, "ArgumentError", _}} -> pass()
    other -> fail("expected an ArgumentError, got #{inspect(other)}")
  end
end

test "square_all" do
  assert [1, 4, 9] = student_call!(Solution.square_all([1, 2, 3]))
end

# Interactive: all calls of one test reach the same VM.
test "counter keeps state across calls", max_score: 2 do
  pid = student_call!(Solution.counter())
  results = for _ <- 1..3, do: student_call(Solution.increment(pid))

  case Enum.map(results, &elem(&1, 1)) do
    [1, 2, 3] -> pass()
    [1 | _] -> score(1, "the count is not kept")
    _ -> fail("got #{inspect(results)}")
  end
end

# Kept state: the stacks never leave the student VM; only popped values do.
test "stack", max_score: 2 do
  # student_call! fails the test unless the call succeeds.
  s = student_call!(Solution.new_stack(), return: :handle)
  s = student_call!(Solution.push(s, 1), return: :handle)
  s = student_call!(Solution.push(s, 2), return: :handle)
  assert {2, s} = student_call!(Solution.pop(s), return: {:value, :handle})
  assert {1, _} = student_call!(Solution.pop(s), return: {:value, :handle})
end

test "naturals" do
  naturals = student_call!(Solution.naturals(), return: {:stream, :value})
  assert Enum.take(naturals, 3) == [0, 1, 2]
end
