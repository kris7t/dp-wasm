defmodule DpPopcorn.DiagnosticsTest do
  use ExUnit.Case, async: false

  alias DpPopcorn.{Diagnostics, Source, Student}

  @file_name "solution.exs"

  defp compile(source), do: Student.compile(source, @file_name)

  # What the editor's checks report (see `DpPopcorn.Language.check/2`).
  defp parse(source) do
    case Diagnostics.parse(source, @file_name) do
      {:ok, _, warnings} -> Diagnostics.report(warnings, source, @file_name)
      {:error, diagnostics} -> Diagnostics.report(diagnostics, source, @file_name)
    end
  end

  defp at(line, column), do: %{line: line, column: column}

  test "compiling reports errors before warnings, in UTF-16 columns from 0" do
    source = """
    defmodule Positions do
      def f(x), do: 1
      def g, do: "😀" <> zed
    end
    """

    assert %{ok: false, diagnostics: [error, warning]} = compile(source)

    assert error == %{
             severity: "error",
             message: ~s(undefined variable "zed"),
             from: at(3, 21),
             to: at(3, 24)
           }

    assert %{severity: "warning", message: "variable \"x\" is unused" <> _} = warning
    assert warning.from == at(2, 8)
    assert warning.to == at(2, 9)
  end

  test "parsing and compiling report the same syntax errors" do
    for {source, message, from} <- [
          {"a = 1 2", ~s(syntax error before: "2"), at(1, 6)},
          {"def f do\n  1\n", "missing terminator: end", at(1, 6)},
          {"x = (1\nend\n",
           ~s[unexpected reserved word: end (expected ")" to close "(" on line 1)], at(2, 0)}
        ] do
      expected = [%{severity: "error", message: message, from: from}]
      assert parse(source) == expected
      assert compile(source) == %{ok: false, diagnostics: expected}
    end
  end

  test "parsing and compiling report the same warnings of the parser" do
    source = "defmodule Charlist do\n  def f, do: 'a'\nend\n"
    assert [%{severity: "warning", from: %{line: 2, column: 13}}] = warnings = parse(source)
    assert %{ok: true, diagnostics: ^warnings} = compile(source)
  end

  test "parsing doesn't run the source" do
    assert parse("raise \"ran\"\n") == []
  end

  test "failures of compile-time code are where they happened in the submission" do
    source = "\nEnum.each([1], fn _ -> raise \"boom\" end)\n"
    assert %{ok: false, diagnostics: [failure]} = compile(source)
    assert %{severity: "error", message: "** (RuntimeError) boom" <> _} = failure
    assert failure.from == at(2, 0)
  end

  test "reserved modules are reported where the submission defines them" do
    source = "defmodule Mine do\nend\ndefmodule Enum do\nend\ndefmodule :lists do\nend\n"
    assert %{ok: false, diagnostics: [enum, lists]} = compile(source)
    assert %{message: "the submission defines Enum" <> _, from: %{line: 3, column: 10}} = enum
    assert %{message: "the submission defines :lists" <> _, from: %{line: 5, column: 0}} = lists

    # Only known once it ran.
    source = "Module.create(Grader.Computed, nil, file: \"solution.exs\", line: 1)\n"
    assert %{ok: false, diagnostics: [computed]} = compile(source)
    assert computed.message =~ "Grader.Computed"
    refute Map.has_key?(computed, :from)
  end

  test "diagnostics of other files say so instead of having a position" do
    source = "defmodule Elsewhere do\n  @file \"other.ex\"\n  def f(x), do: 1\nend\n"
    assert %{ok: true, diagnostics: [warning]} = compile(source)
    assert "other.ex:3:9: variable \"x\" is unused" <> _ = warning.message
    refute Map.has_key?(warning, :from)
  end

  test "columns convert between graphemes and UTF-16" do
    lines = Source.lines("a\n👨‍👩‍👧é😀b")
    assert Source.position(lines, 2, 1) == at(2, 0)
    assert Source.position(lines, 2, 4) == at(2, 11)
    assert Source.elixir_column(lines, 2, 11) == 4
    assert Source.position(lines, 9, 3) == at(9, 0)
    assert Source.elixir_column(lines, 9, 3) == 1
  end
end
