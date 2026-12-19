# Public tests: may be shipped to browsers for pre-submission checks.
use Grader

# The top level runs once, when the grader is compiled: the expected answer
# comes from the (compile-only) reference solution, and the test captures it.
expected = FibReference.fib(10)

test "fib(10)" do
  FibChecks.check_fib(10, expected)
end

test "greet returns :ok" do
  assert :ok = student_call!(Solution.greet("Ada"))
end
