# Example: Fibonacci

Students submit a module `Solution` with:

- `fib(n)`: the n-th Fibonacci number; raises `ArgumentError` for negative `n`.
- `apply_twice(f, x)`: `f.(f.(x))`.
- `greet(name)`: prints `Hello, <name>!` and returns `:ok`.
- `counter/0`: starts a process; `increment(pid)` returns the incremented count
  (an interactive test: several calls reach the same VM).

`submissions/` holds sample submissions, including malicious ones.
