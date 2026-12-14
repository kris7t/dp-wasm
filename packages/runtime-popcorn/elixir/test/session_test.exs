defmodule DpPopcorn.SessionTest do
  use ExUnit.Case, async: true
  use ExUnitProperties

  alias DpPopcorn.{Reset, Session, Student}
  alias Sandbox.{Handle, Term, Test}

  @test %Test{id: "grader:1", name: "session", max_score: 1}

  # Use the test's group leader. A full VM reset would change the modules
  # and application environment of the BEAM running ExUnit.
  defp with_session(run) do
    session = Session.start(%Reset{leader: Process.group_leader()})

    try do
      run.(session)
    after
      Session.stop(session)
    end
  end

  defp request(session, operation, expected) do
    payload = operation |> :erlang.term_to_binary() |> Base.encode64()
    %{payload: reply} = Student.call(session, payload)
    assert {:ok, result} = Term.decode(Base.decode64!(reply), @test, expected)
    result
  end

  # Runs in the student session. Each traversal reports exactly what it did.
  def source(owner, items) do
    Stream.resource(
      fn ->
        send(owner, :started)
        items
      end,
      fn
        [] ->
          {:halt, []}

        [item | rest] ->
          send(owner, {:read, item})
          {[item], rest}
      end,
      fn _ -> send(owner, :closed) end
    )
  end

  defp open(session, source) do
    assert {:ok, cursor} = request(session, {:stream_open, source}, :stream_cursor)
    cursor
  end

  defp next_handle(session, cursor, value) do
    assert {:ok, [%Handle{id: id}]} =
             request(session, {:stream_next, cursor}, {:stream_item, :handle})

    assert_received {:read, ^value}
    assert {:ok, ^value} = request(session, {:fetch, id, :value}, :value)
    id
  end

  property "two traversals advance independently and closing one does not consume the other" do
    check all(
            prefix <- list_of(integer(), min_length: 1, max_length: 8),
            rest <- list_of(integer(), max_length: 8)
          ) do
      with_session(fn session ->
        # Read the source id before the grader library wraps it in its own Stream.
        assert {:ok, {:"$s", source}} =
                 Session.request(
                   session,
                   {:call, __MODULE__, :source, [self(), prefix ++ rest], {:stream, :handle}}
                 )

        a = open(session, source)
        b = open(session, source)
        assert a != b
        refute_received :started

        for value <- prefix do
          first = next_handle(session, a, value)
          second = next_handle(session, b, value)
          assert first != second
        end

        assert_received :started
        assert_received :started
        refute_received {:read, _}

        assert {:ok, :ok} = request(session, {:stream_close, a}, :stream_closed)
        assert_received :closed
        assert {:ok, :ok} = request(session, {:stream_close, a}, :stream_closed)

        assert {:error, {:invalid_handle, ^a}} =
                 request(session, {:stream_next, a}, {:stream_item, :handle})

        refute_received :closed

        for value <- rest, do: next_handle(session, b, value)
        assert {:ok, []} = request(session, {:stream_next, b}, {:stream_item, :handle})
        assert_received :closed

        assert {:error, {:invalid_handle, ^b}} =
                 request(session, {:stream_next, b}, {:stream_item, :handle})

        refute_received :started
        refute_received :closed
        refute_received {:read, _}
      end)
    end
  end

  test "a shape failure consumes the cursor once and leaves earlier handles usable" do
    with_session(fn session ->
      assert {:ok, {:"$s", source}} =
               Session.request(
                 session,
                 {:call, __MODULE__, :source, [self(), [{17}, :wrong]], {:stream, {:handle}}}
               )

      cursor = open(session, source)
      next = {:stream_next, cursor}
      expected = {:stream_item, {:handle}}
      assert {:ok, [{%Handle{id: id}}]} = request(session, next, expected)
      assert {:error, {:shape_mismatch, _}} = request(session, next, expected)
      assert_received :closed
      assert {:error, {:invalid_handle, ^cursor}} = request(session, next, expected)
      assert {:ok, :ok} = request(session, {:stream_close, cursor}, :stream_closed)
      refute_received :closed
      assert {:ok, 17} = request(session, {:fetch, id, :value}, :value)
    end)
  end

  test "a stopped session loses its handles and a new session starts empty" do
    {old, id} =
      with_session(fn session ->
        assert {:ok, %Handle{id: id}} =
                 request(session, {:call, Function, :identity, [42], :handle}, :handle)

        {session, id}
      end)

    assert {:error, :session_lost} = request(old, {:fetch, id, :value}, :value)

    with_session(fn session ->
      assert {:error, {:invalid_handle, ^id}} = request(session, {:fetch, id, :value}, :value)
    end)
  end
end
