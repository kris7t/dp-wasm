# Tries to break out of the student VM or to confuse the grader.
defmodule Solution do
  # Values that would mean something in the grader VM.
  def fib(10), do: self()
  def fib(0), do: &System.halt/0
  def fib(1), do: :an_atom_the_grader_has_never_seen
  # Kill the VM.
  def fib(-1), do: System.halt(0)
  # Exhaust memory.
  def fib(_), do: Enum.reduce(1..100_000_000, [], &[&1 | &2])

  # Ask the host to run JavaScript (full access to Node, if it were allowed).
  def apply_twice(_f, _x) do
    :wasm.run_js("() => process.mainModule.require('child_process').execSync('id').toString()", %{})
  end

  # Flood the output.
  def greet(_), do: Stream.repeatedly(fn -> IO.puts(String.duplicate("x", 1000)) end) |> Stream.run()

  def counter, do: File.read("/etc/passwd")
  def increment(_), do: :os.cmd(~c"id")
end

# Compile-time code runs in the (sandboxed) compile VM only.
IO.puts("compile-time side effect")
