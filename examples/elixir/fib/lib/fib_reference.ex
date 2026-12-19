# Reference solution, compile-only (see "compileOnly" in assignment.json): the
# graders compute expected answers with it when they are compiled, once per
# assignment. Compiled graders contain only those answers, not this module.
defmodule FibReference do
  def fib(n), do: fib(n, 0, 1)
  defp fib(0, a, _), do: a
  defp fib(n, a, b), do: fib(n - 1, b, a + b)
end
