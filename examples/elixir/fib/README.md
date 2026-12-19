# Example: Fibonacci

Students submit a module `Solution` with:

- `fib(n)`: the n-th Fibonacci number; raises `ArgumentError` for negative `n`.
- `square_all(list)`: the squares of the numbers in `list`, in order.
- `greet(name)`: prints `Hello, <name>!` and returns `:ok`.
- `counter/0`: starts a process; `increment(pid)` returns the incremented count
  (an interactive test: several calls reach the same VM).
- `new_stack/0`, `push(stack, x)` and `pop(stack)`, which returns `{x, stack}`:
  the grader keeps stacks in the student VM as handles and only inspects `x`.
- `naturals/0`: the infinite stream 0, 1, 2, …

`submissions/` holds sample submissions, including malicious ones.
