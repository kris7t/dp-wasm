# Public tests: may be shipped to browsers for pre-submission checks.
import ExUnit.Assertions
require Sandbox

FibChecks.fib_test(10)

Sandbox.test "greet returns :ok" do
  t -> assert {:ok, :ok} = Sandbox.call(t, Solution, :greet, ["Ada"])
end
