defmodule Grader.Assertions do
  @moduledoc """
  ExUnit-style assertions for grader scripts.

  Import this module in place of `ExUnit.Assertions`. Assertions support
  the usual message argument and additionally accept a grader verdict, such
  as `{:score, 1, "The first part is correct."}` or `{:fail, nil}`.
  Bare failure and score verdicts use the assertion's diagnostic as feedback.
  Successful matching assertions bind variables in the caller's scope,
  including assertions with a message or verdict.

      assert {:ok, answer} = Grader.call(Solution.solve(input)), "No answer"
      assert answer == expected, {:score, 1, "Incorrect answer"}

  Within a test, a failed assertion finishes the test with the chosen
  verdict. Expressions evaluated by an assertion retain their normal
  exception semantics. The macro forms evaluate their failure action only
  if the assertion fails.
  """

  defmacro assert(assertion, action \\ nil),
    do: expand(:assert, [assertion], action, __CALLER__)

  defmacro refute(assertion, action \\ nil),
    do: expand(:refute, [assertion], action, __CALLER__)

  defmacro assert_receive(pattern, timeout \\ nil, action \\ nil),
    do: expand(:assert_receive, [pattern, timeout], action, __CALLER__)

  defmacro assert_received(pattern, action \\ nil),
    do: expand(:assert_received, [pattern], action, __CALLER__)

  defmacro refute_receive(pattern, timeout \\ nil, action \\ nil),
    do: expand(:refute_receive, [pattern, timeout], action, __CALLER__)

  defmacro refute_received(pattern, action \\ nil),
    do: expand(:refute_received, [pattern], action, __CALLER__)

  def assert_in_delta(value1, value2, delta, action \\ nil),
    do: check(fn -> ExUnit.Assertions.assert_in_delta(value1, value2, delta) end, action)

  def refute_in_delta(value1, value2, delta, action \\ nil),
    do: check(fn -> ExUnit.Assertions.refute_in_delta(value1, value2, delta) end, action)

  def assert_raise(exception, fun),
    do: check(fn -> ExUnit.Assertions.assert_raise(exception, fun) end, nil)

  def assert_raise(exception, fun, action) when is_function(fun, 0),
    do: check(fn -> ExUnit.Assertions.assert_raise(exception, fun) end, action)

  def assert_raise(exception, message, fun),
    do: assert_raise(exception, message, fun, nil)

  def assert_raise(exception, message, fun, action),
    do: check(fn -> ExUnit.Assertions.assert_raise(exception, message, fun) end, action)

  def flunk(action \\ nil),
    do: failed(ExUnit.AssertionError.exception(message: "Flunked!"), action)

  # These helpers capture an exception, exit or throw for further checks.
  for name <- [:catch_error, :catch_exit, :catch_throw] do
    defmacro unquote(name)(expression) do
      expanded = expand(unquote(name), [expression], nil, __CALLER__)

      quote do
        Grader.Assertions.__check__(fn -> unquote(expanded) end, fn -> nil end)
      end
    end
  end

  # Use ExUnit's macro expansion so matching, hygiene, single evaluation and
  # diagnostics work as usual. Redirect its generated failure sites, leaving
  # the caller's expressions outside the failure handler. In particular a
  # try/rescue around the whole expansion would hide its pattern bindings.
  # The expansion is tested against the pinned Elixir version. The first
  # hygienic variable belongs to the assertion itself. Its counter separates
  # the generated failure sites from those of macros expanded in its input.
  defp expand(name, arguments, action, caller) do
    env = %{caller | requires: :ordsets.add_element(ExUnit.Assertions, caller.requires)}
    expanded = Macro.expand_once({{:., [], [ExUnit.Assertions, name]}, [], arguments}, env)

    counter =
      expansion_counter(expanded) ||
        raise ArgumentError, "unexpected ExUnit assertion expansion: #{name}/#{length(arguments)}"

    Macro.postwalk(expanded, &redirect_failure(&1, counter, action, name))
  end

  defp expansion_counter(ast) do
    Enum.find_value(Macro.prewalker(ast), fn
      {_, meta, ExUnit.Assertions} when is_list(meta) -> meta[:counter]
      _ -> nil
    end)
  end

  defp redirect_failure(
         {:raise, _, [{:__aliases__, meta, [:ExUnit, :AssertionError]}, opts]} = node,
         counter,
         action,
         _name
       ) do
    if meta[:counter] == counter do
      quote do
        Grader.Assertions.__failed__(
          ExUnit.AssertionError.exception(unquote(opts)),
          fn -> unquote(action) end
        )
      end
    else
      node
    end
  end

  defp redirect_failure(
         {{:., _, [{:__aliases__, meta, [:ExUnit, :Assertions]}, :assert]}, _, [value, opts]} =
           node,
         counter,
         action,
         _name
       ) do
    if meta[:counter] == counter do
      quote do
        Grader.Assertions.__assert__(unquote(value), unquote(opts), fn -> unquote(action) end)
      end
    else
      node
    end
  end

  defp redirect_failure(
         {{:., _, [{:__aliases__, meta, [:ExUnit, :Assertions]}, :__timeout__]}, _, args} = call,
         counter,
         action,
         _name
       )
       when length(args) == 5 do
    if meta[:counter] == counter do
      quote do
        Grader.Assertions.__check__(fn -> unquote(call) end, fn -> unquote(action) end)
      end
    else
      call
    end
  end

  # ExUnit expands refute(match?(...)) to an unqualified refute/2 call.
  defp redirect_failure({:refute, _, [value, opts]} = node, counter, action, _name) do
    if expansion_counter(opts) == counter do
      quote do
        Grader.Assertions.__refute__(unquote(value), unquote(opts), fn -> unquote(action) end)
      end
    else
      node
    end
  end

  defp redirect_failure({:flunk, _, [message]} = node, counter, action, name) do
    cond do
      expansion_counter(message) != counter ->
        node

      name in [:catch_error, :catch_exit, :catch_throw] ->
        # A capture's own failure must exit its try/catch as an assertion
        # exception, even when the expected kind is a throw.
        quote do: ExUnit.Assertions.flunk(unquote(message))

      true ->
        quote do
          Grader.Assertions.__failed__(
            ExUnit.AssertionError.exception(message: unquote(message)),
            fn -> unquote(action) end
          )
        end
    end
  end

  defp redirect_failure(node, _counter, _action, _name), do: node

  @doc false
  def __assert__(value, opts, action) do
    if value, do: true, else: failed(ExUnit.AssertionError.exception(opts), action.())
  end

  @doc false
  def __refute__(value, opts, action) do
    if value, do: failed(ExUnit.AssertionError.exception(opts), action.()), else: false
  end

  @doc false
  def __failed__(error, action), do: failed(error, action.())

  @doc false
  def __check__(fun, action) do
    fun.()
  rescue
    error in ExUnit.AssertionError -> failed(error, action.())
  end

  defp check(fun, action), do: __check__(fun, fn -> action end)

  defp failed(error, action) do
    case action do
      nil ->
        fail_assertion(error)

      message when is_binary(message) ->
        feedback_failure(message)

      opts when is_list(opts) ->
        fail_assertion(ExUnit.AssertionError.exception(opts))

      verdict ->
        Grader.__finish_assertion__(verdict, fn -> String.trim(Exception.message(error)) end)
    end
  end

  defp fail_assertion(error) do
    if DpPopcorn.GraderContext.active?() do
      Grader.__finish_assertion__(:fail, fn -> String.trim(Exception.message(error)) end)
    else
      raise error
    end
  end

  defp feedback_failure(message) do
    if DpPopcorn.GraderContext.active?() do
      Grader.__finish_assertion__({:fail, message}, nil)
    else
      raise ExUnit.AssertionError, message: message
    end
  end
end
