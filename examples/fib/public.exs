# Public tests: may be shipped to browsers for pre-submission checks.
import ExUnit.Assertions

Sandbox.test("Solution exports the required functions", fn _t ->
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
end)

FibChecks.fib_test(10)

Sandbox.test("greet prints a greeting", fn t ->
  assert {:ok, :ok, "Hello, Ada!\n"} = Sandbox.call(t, Solution, :greet, ["Ada"])
end)
