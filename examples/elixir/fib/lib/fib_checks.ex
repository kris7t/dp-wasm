# Support code shared by the public and the hidden grader (see "include" in
# assignment.json). It is compiled into the graders, never into the student VM.
defmodule FibChecks do
  use Grader

  @doc "Checks `Solution.fib(n)` against the expected answer."
  def check_fib(n, expected) do
    assert ^expected = student_call!(Solution.fib(n))
  end
end
