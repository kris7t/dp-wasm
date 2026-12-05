# Support code shared by the public and the hidden grader (see "include" in
# assignment.json). It is compiled into the graders, never into the student VM.
defmodule FibChecks do
  import ExUnit.Assertions
  require Sandbox

  @doc "Checks `Solution.fib(n)` against the expected answer; the test's result."
  def check_fib(test, n, expected) do
    assert {:ok, ^expected} = Sandbox.call(test, Solution.fib(n))
    :pass
  end
end
