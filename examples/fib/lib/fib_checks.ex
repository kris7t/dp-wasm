# Support code shared by the public and the hidden grader (see "include" in
# assignment.json). It is compiled in the grader VM, never in the student's.
defmodule FibChecks do
  import ExUnit.Assertions
  require Sandbox

  @doc "Reference implementation."
  def fib(n), do: fib(n, 0, 1)
  defp fib(0, a, _), do: a
  defp fib(n, a, b), do: fib(n - 1, b, a + b)

  @doc "A test case checking `Solution.fib(n)` against the reference."
  def fib_test(n, opts \\ []) do
    expected = fib(n)

    Sandbox.test "fib(#{n})", opts do
      t -> assert {:ok, ^expected} = Sandbox.call(t, Solution, :fib, [n])
    end
  end
end
