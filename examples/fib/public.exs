# Public tests: may be shipped to browsers for pre-submission checks.
import ExUnit.Assertions
require Sandbox

# The top level runs once, when the grader is compiled: the expected answer
# comes from the (compile-only) reference solution, and the test captures it.
expected = FibReference.fib(10)

Sandbox.test "fib(10)" do
  t -> FibChecks.check_fib(t, 10, expected)
end

Sandbox.test "greet returns :ok" do
  t -> assert {:ok, :ok} = Sandbox.call(t, Solution, :greet, ["Ada"])
end
