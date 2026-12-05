defmodule Solution do
  # Exponential fib: fib(90) times out; fib(-1) never terminates.
  def fib(0), do: 0
  def fib(1), do: 1
  def fib(n), do: fib(n - 1) + fib(n - 2)

  def square_all(list), do: Enum.map(list, &(&1 * 2))
  def greet(name), do: IO.write("Hi #{name}")
end
