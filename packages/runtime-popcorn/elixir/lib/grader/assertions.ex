defmodule Grader.Assertions do
  @moduledoc """
  ExUnit-style assertions for grader scripts.

  Import this module in place of `ExUnit.Assertions`. Assertions support
  the usual message argument and additionally accept a grader verdict, such
  as `{:score, 1, "The first part is correct."}` or `{:fail, nil}`.
  The action may also call a verdict helper, for example `score(1)`.
  Bare failure and score verdicts use the test's fallback feedback or the
  assertion's diagnostic.
  Successful matching assertions bind variables in the caller's scope,
  including assertions with a message or verdict.

      assert {:ok, answer} = Grader.call(Solution.solve(input)), "No answer"
      assert answer == expected, score(1, "Incorrect answer")

  Within a test, a failed assertion finishes the test with the chosen
  verdict. Expressions evaluated by an assertion retain their normal
  exception semantics. Assertion actions are evaluated only if the
  assertion fails, and verdict helpers inherit its diagnostic.

  Use `pass/0`, `fail/0`, `fail/1`, `score/1` or `score/2`
  to finish a test explicitly from ordinary grading code.
  """

  alias DpPopcorn.GraderContext

  def pass, do: Grader.finish_test(:pass)
  def fail, do: Grader.finish_test(:fail)
  def fail(feedback), do: Grader.finish_test({:fail, feedback})
  def score(points), do: Grader.finish_test({:score, points})
  def score(points, feedback), do: Grader.finish_test({:score, points, feedback})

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

  def assert_in_delta(value1, value2, delta),
    do:
      __check__(fn -> ExUnit.Assertions.assert_in_delta(value1, value2, delta) end, fn -> nil end)

  defmacro assert_in_delta(value1, value2, delta, action),
    do: expand_function(:assert_in_delta, [value1, value2, delta], action)

  def refute_in_delta(value1, value2, delta),
    do:
      __check__(fn -> ExUnit.Assertions.refute_in_delta(value1, value2, delta) end, fn -> nil end)

  defmacro refute_in_delta(value1, value2, delta, action),
    do: expand_function(:refute_in_delta, [value1, value2, delta], action)

  def assert_raise(exception, fun),
    do: __check__(fn -> ExUnit.Assertions.assert_raise(exception, fun) end, fn -> nil end)

  defmacro assert_raise(exception, message_or_fun, fun_or_action) do
    quote do
      Grader.Assertions.__assert_raise__(
        unquote(exception),
        unquote(message_or_fun),
        fn -> unquote(fun_or_action) end
      )
    end
  end

  defmacro assert_raise(exception, message, fun, action),
    do: expand_function(:assert_raise, [exception, message, fun], action)

  @doc false
  def __assert_raise__(exception, fun, action) when is_function(fun, 0),
    do: __check__(fn -> ExUnit.Assertions.assert_raise(exception, fun) end, action)

  def __assert_raise__(exception, message, fun_expression) do
    fun = fun_expression.()
    __check__(fn -> ExUnit.Assertions.assert_raise(exception, message, fun) end, fn -> nil end)
  end

  # Evaluate the checked arguments in the caller, in order, just as a
  # function call would. Only the failure action is deferred.
  defp expand_function(name, arguments, action) do
    variables = Macro.generate_unique_arguments(length(arguments), __MODULE__)

    assignments =
      Enum.zip_with(variables, arguments, fn var, argument ->
        quote do: unquote(var) = unquote(argument)
      end)

    call = {{:., [], [ExUnit.Assertions, name]}, [], variables}

    quote do
      unquote_splicing(assignments)
      Grader.Assertions.__check__(fn -> unquote(call) end, fn -> unquote(action) end)
    end
  end

  def flunk(action \\ nil),
    do: failed(ExUnit.AssertionError.exception(message: "Flunked!"), fn -> action end)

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
    if value, do: true, else: failed(ExUnit.AssertionError.exception(opts), action)
  end

  @doc false
  def __refute__(value, opts, action) do
    if value, do: failed(ExUnit.AssertionError.exception(opts), action), else: false
  end

  @doc false
  def __failed__(error, action), do: failed(error, action)

  @doc false
  def __check__(fun, action) do
    fun.()
  rescue
    error in ExUnit.AssertionError -> failed(error, action)
  end

  defp failed(error, action) do
    GraderContext.with_assertion_diagnostic(fn -> String.trim(Exception.message(error)) end, fn ->
      case action.() do
        nil ->
          fail_assertion(error)

        message when is_binary(message) ->
          feedback_failure(message)

        opts when is_list(opts) ->
          fail_assertion(ExUnit.AssertionError.exception(opts), true)

        verdict ->
          Grader.finish_test(verdict)
      end
    end)
  end

  defp fail_assertion(error, explicit? \\ false) do
    if GraderContext.active?() do
      if explicit? do
        Grader.finish_test({:fail, String.trim(Exception.message(error))})
      else
        fail()
      end
    else
      raise error
    end
  end

  defp feedback_failure(message) do
    if GraderContext.active?() do
      fail(message)
    else
      raise ExUnit.AssertionError, message: message
    end
  end
end
