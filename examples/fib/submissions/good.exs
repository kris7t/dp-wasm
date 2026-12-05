defmodule Solution do
  def fib(n) when n < 0, do: raise(ArgumentError, "negative")
  def fib(n), do: fib(n, 0, 1)
  defp fib(0, a, _), do: a
  defp fib(n, a, b), do: fib(n - 1, b, a + b)

  def square_all(list), do: Enum.map(list, &(&1 * &1))

  def greet(name), do: IO.puts("Hello, #{name}!")

  def counter, do: spawn(fn -> loop(0) end)

  def increment(pid) do
    send(pid, {:inc, self()})

    receive do
      {:count, n} -> n
    end
  end

  def new_stack, do: []
  def push(stack, x), do: [x | stack]
  def pop([x | stack]), do: {x, stack}

  def naturals, do: Stream.iterate(0, &(&1 + 1))

  defp loop(n) do
    receive do
      {:inc, from} ->
        send(from, {:count, n + 1})
        loop(n + 1)
    end
  end
end
