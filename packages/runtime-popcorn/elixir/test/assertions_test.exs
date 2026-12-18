defmodule GraderAssertionsTest do
  use ExUnit.Case, async: true

  require Grader.Assertions, as: A

  test "matches with a message, evaluating the right side once and retaining bindings" do
    expected = 42

    A.assert(
      {:ok, ^expected, value} =
        (
          send(self(), :evaluated)
          {:ok, 42, "answer"}
        ),
      (
        send(self(), :evaluated_action)
        "Wrong answer"
      )
    )

    assert value == "answer"
    assert_received :evaluated
    refute_received :evaluated
    refute_received :evaluated_action

    A.assert(<<size, payload::binary-size(size)>> = <<2, "ab">>, "Wrong binary")
    assert size == 2
    assert payload == "ab"
  end

  test "reports a matching failure with its message or ExUnit diagnostic" do
    assert_raise ExUnit.AssertionError, ~r/No answer/, fn ->
      A.assert({:ok, _} = {:error, :timeout}, "No answer")
    end

    assert_raise ExUnit.AssertionError, ~r/match \(=\) failed/, fn ->
      A.assert({:ok, _} = {:error, :timeout})
    end

    assert_raise ExUnit.AssertionError, ~r/Assertion with == failed/, fn ->
      A.assert(1 == 2)
    end

    assert_raise ExUnit.AssertionError, ~r/Expected truthy/, fn ->
      A.assert(nil = nil)
    end
  end

  test "preserves exceptions from the checked expression" do
    assert_raise RuntimeError, "grader bug", fn ->
      A.assert(raise("grader bug"), "Wrong feedback")
    end

    assert_raise ExUnit.AssertionError, ~r/Expected truthy, got false/, fn ->
      A.assert(ExUnit.Assertions.assert(false), "Wrong feedback")
    end

    assert_raise ExUnit.AssertionError, ~r/Inner check/, fn ->
      A.assert(ExUnit.Assertions.flunk("Inner check"), "Wrong feedback")
    end
  end

  test "extends the receive and refute macros without losing their bindings" do
    send(self(), {:answer, 42})
    A.assert_receive({:answer, value}, 0, "No answer")
    assert value == 42

    send(self(), {:answer, 7})
    A.assert_received({:answer, second}, "No answer")
    assert second == 7

    A.refute_received(:absent)
    A.refute_receive(:absent, 0)
    A.refute(false)
    reply = Process.get(:reply, {:error, :timeout})
    refute A.refute(match?({:ok, _}, reply), "Unexpected answer")

    assert_raise ExUnit.AssertionError, ~r/Unexpected answer/, fn ->
      A.refute(match?({:ok, _}, {:ok, 42}), "Unexpected answer")
    end

    assert_raise ExUnit.AssertionError, ~r/Unexpected/, fn ->
      A.refute(true, "Unexpected")
    end

    assert_raise ExUnit.AssertionError, ~r/Missing/, fn ->
      A.assert_received(:absent, "Missing")
    end

    assert_raise ExUnit.AssertionError, ~r/Missing/, fn ->
      A.assert_receive(:absent, 0, "Missing")
    end

    send(self(), :unexpected)

    assert_raise ExUnit.AssertionError, ~r/Unexpected/, fn ->
      A.refute_received(:unexpected, "Unexpected")
    end

    send(self(), :unexpected)

    assert_raise ExUnit.AssertionError, ~r/Unexpected/, fn ->
      A.refute_receive(:unexpected, 0, "Unexpected")
    end
  end

  test "retains ExUnit's numerical, exception and capture helpers" do
    A.assert_in_delta(1, 1.1, 0.2)
    A.refute_in_delta(1, 2, 0.2)
    assert %RuntimeError{} = A.assert_raise(RuntimeError, "boom", fn -> raise "boom" end)
    assert %RuntimeError{} = A.catch_error(raise "boom")
    assert :reason = A.catch_exit(exit(:reason))
    assert :term = A.catch_throw(throw(:term))

    assert_raise ExUnit.AssertionError, ~r/Expected to catch throw/, fn ->
      A.catch_throw(:nothing)
    end

    assert_raise ExUnit.AssertionError, ~r/Too far/, fn ->
      A.assert_in_delta(1, 2, 0.1, "Too far")
    end

    assert_raise ExUnit.AssertionError, ~r/Too close/, fn ->
      A.refute_in_delta(1, 1.1, 0.2, "Too close")
    end

    assert_raise ExUnit.AssertionError, ~r/No exception/, fn ->
      A.assert_raise(RuntimeError, fn -> :ok end, "No exception")
    end

    assert_raise ExUnit.AssertionError, ~r/Flunked/, fn -> A.flunk() end
  end

  test "evaluates numerical and exception assertion actions only on failure" do
    A.assert_in_delta(
      value =
        (
          send(self(), :evaluated)
          1.1
        ),
      1,
      0.2,
      A.fail("Unexpected failure")
    )

    assert value == 1.1
    assert_received :evaluated
    refute_received :evaluated

    A.refute_in_delta(1, 2, 0.2, A.fail("Unexpected failure"))

    throwing = fn -> raise "boom" end
    assert %RuntimeError{} = A.assert_raise(RuntimeError, throwing, A.fail("Unexpected failure"))

    assert %RuntimeError{} =
             A.assert_raise(RuntimeError, "boom", throwing, A.fail("Unexpected failure"))

    assert_raise ExUnit.AssertionError, ~r/Inner check/, fn ->
      value = Process.get(:checked_value)

      A.assert_in_delta(
        value || ExUnit.Assertions.flunk("Inner check"),
        1,
        0.1,
        "Wrong feedback"
      )
    end
  end
end
