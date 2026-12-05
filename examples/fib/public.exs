# Public tests: may be shipped to browsers for pre-submission checks.
import ExUnit.Assertions
require Sandbox

Sandbox.test "Solution exports the required functions" do
  _ ->
    missing =
      for {f, a} <-
            [
              fib: 1,
              apply_twice: 2,
              greet: 1,
              counter: 0,
              increment: 1,
              new_stack: 0,
              push: 2,
              pop: 1,
              naturals: 0
            ],
          not Sandbox.exported?(Solution, f, a),
          do: "Solution.#{f}/#{a}"

    if missing == [], do: :pass, else: {:fail, "Missing: #{Enum.join(missing, ", ")}"}
end

FibChecks.fib_test(10)

Sandbox.test "greet returns :ok" do
  t -> assert {:ok, :ok} = Sandbox.call(t, Solution, :greet, ["Ada"])
end
