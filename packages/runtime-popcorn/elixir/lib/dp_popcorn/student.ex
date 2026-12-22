defmodule DpPopcorn.Student do
  @moduledoc """
  Student-VM side: compiles the submission once (in its own VM), loads the
  compiled modules into the VM of each test and starts the test's session,
  and passes calls to the session.

  Requests and replies are ETF; replies use `DpPopcorn.Transfer`'s encoding,
  so graders can decode them without creating atoms.
  """

  alias DpPopcorn.{Diagnostics, Isolate, Reset, Session, Transfer}

  def compile(source, file) do
    case compile_modules(source, file) do
      {:ok, modules, diagnostics} ->
        %{ok: true, artifact: encode(modules), diagnostics: Enum.map(diagnostics, &format/1)}

      {:error, diagnostics} ->
        %{ok: false, diagnostics: Enum.map(diagnostics, &format/1)}
    end
  end

  @doc """
  What `compile/2` would report, warnings included: diagnostics as Elixir
  gives them, or messages without a position. Unloads the modules, so that
  the VM can compile another version of them.
  """
  def diagnose(source, file) do
    case compile_modules(source, file) do
      {:ok, modules, diagnostics} ->
        for {mod, _} <- modules do
          :code.purge(mod)
          :code.delete(mod)
        end

        diagnostics

      {:error, diagnostics} ->
        diagnostics
    end
  end

  defp format(message) when is_binary(message), do: message
  defp format(diagnostic), do: Diagnostics.format(diagnostic)

  # The modules as `{name, binary}`, and diagnostics, which are messages
  # where the compiler didn't make them.
  defp compile_modules(source, file) do
    # Modules the VM knows before the submission's: it may not redefine them.
    known = MapSet.new(:code.all_available(), fn {name, _file, _loaded} -> to_string(name) end)
    known? = &MapSet.member?(known, to_string(&1))

    # Checked before compiling too: redefining, say, Enum would break the
    # compiler itself. Names computed while compiling are checked after.
    case for mod <- declared_modules(source), reserved?(mod, known?), do: mod do
      [] -> compile_checked(source, file, known?)
      reserved -> {:error, Enum.map(Enum.uniq(reserved), &reserved_message/1)}
    end
  end

  defp compile_checked(source, file, known?) do
    result =
      Isolate.run(fn ->
        Code.with_diagnostics(fn ->
          try do
            {:ok, Code.compile_string(source, file)}
          catch
            # E.g. raised by code that runs while compiling: where in the
            # submission, since there is no diagnostic.
            kind, reason ->
              {:error, Diagnostics.format_failure(kind, reason, __STACKTRACE__, [file])}
          end
        end)
      end)

    reserved =
      case result do
        {:ok, {{:ok, modules}, _}} ->
          for {mod, _} <- modules, reserved?(mod, known?), do: mod

        _ ->
          []
      end

    case result do
      {:ok, {{:ok, _modules}, _diagnostics}} when reserved != [] ->
        {:error, Enum.map(reserved, &reserved_message/1)}

      {:ok, {{:ok, modules}, diagnostics}} ->
        {:ok, for({mod, bin} <- modules, do: {mod, bin}), diagnostics}

      {:ok, {{:error, message}, diagnostics}} ->
        errors = for %{severity: :error} = d <- diagnostics, do: d
        {:error, if(errors == [], do: [message], else: errors)}

      {:error, reason} ->
        {:error, ["Compilation failed: #{inspect(reason)}"]}
    end
  end

  @doc """
  Loads the compiled modules into this VM, unless it has them (`loaded?`),
  and returns the test's session, in `scope` (see `DpPopcorn.Reset`), as is
  the code the modules run when loaded. Modules the VM already knows are
  refused: in a fresh VM, this runs before any of the submission's code does,
  so unlike the check when compiling, it can't have been tampered with.
  """
  def load(_artifact, scope, true), do: {:ok, Session.start(scope)}

  def load(artifact, scope, false) do
    result =
      Isolate.run(fn ->
        Reset.enter(scope)
        modules = decode(artifact)

        case Enum.filter(modules, fn {mod, _} -> reserved?(mod, &known?/1) end) do
          [] -> :ok
          [{mod, _} | _] -> raise ArgumentError, reserved_message(mod)
        end

        for {mod, bin} <- modules do
          {:module, ^mod} = :code.load_binary(mod, ~c"#{mod}", bin)
        end
      end)

    case result do
      {:ok, _} -> {:ok, Session.start(scope)}
      {:error, reason} -> {:error, inspect(reason)}
    end
  end

  @doc "Runs a call, next or fetch request in the session."
  def call(session, payload) do
    result =
      if is_nil(session) or not Process.alive?(session) do
        {:error, Transfer.encode(:session_lost)}
      else
        Session.request(session, decode(payload))
      end

    %{payload: encode(result)}
  end

  # The submission may only define new modules: none the VM already has (the
  # standard library, Popcorn, this stub), and none in the sandbox's own
  # namespaces, existing or not. (Not a security boundary: once its code
  # runs, the submission can load what it likes into its own VM, which is
  # why nothing it sends is trusted. But no module of the runtime is replaced
  # before then, and a clash, say with a module named Grader, is reported.)
  @namespaces ["Elixir.DpPopcorn", "Elixir.Grader", "Elixir.DpGrader", "Elixir.Popcorn"]

  defp reserved?(mod, known?) do
    name = Atom.to_string(mod)
    known?.(mod) or Enum.any?(@namespaces, &(name == &1 or String.starts_with?(name, &1 <> ".")))
  end

  # The modules `defmodule` declares with literal names, nested ones included.
  defp declared_modules(source) do
    case Code.string_to_quoted(source) do
      {:ok, quoted} -> declared(quoted, nil)
      {:error, _} -> []
    end
  end

  defp declared({:defmodule, _, [name, body]}, parent) do
    mod =
      case name do
        {:__aliases__, _, [first | _] = parts} when is_atom(first) and parent != nil ->
          Module.concat([parent | parts])

        {:__aliases__, _, [first | _] = parts} when is_atom(first) ->
          Module.concat(parts)

        atom when is_atom(atom) ->
          atom

        _computed ->
          nil
      end

    if mod == nil, do: declared(body, parent), else: [mod | declared(body, mod)]
  end

  defp declared({_, _, args}, parent) when is_list(args),
    do: Enum.flat_map(args, &declared(&1, parent))

  defp declared(list, parent) when is_list(list), do: Enum.flat_map(list, &declared(&1, parent))
  defp declared({a, b}, parent), do: declared(a, parent) ++ declared(b, parent)
  defp declared(_other, _parent), do: []

  defp known?(mod), do: :code.is_loaded(mod) != false or :code.which(mod) != :non_existing

  defp reserved_message(mod) do
    "error: the submission defines #{inspect(mod)}, which is reserved: " <>
      "use a module name of its own"
  end

  defp encode(term), do: term |> :erlang.term_to_binary() |> Base.encode64()
  defp decode(base64), do: base64 |> Base.decode64!() |> :erlang.binary_to_term()
end
