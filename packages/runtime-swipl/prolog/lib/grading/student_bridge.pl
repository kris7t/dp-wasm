:- module(dp_swipl_student,
          [ compile_submission/2, load_qlf/2, halted_reply/1, load_submission/1,
            step/2, finish_session/0, stop/0 ]).

:- use_module('../shared/bridge_io').
:- use_module(bridge_term).
:- use_module(bridge_handles, [save_snapshot/2, load_snapshot/2, clear_snapshots/0]).
:- use_module('../shared/diagnostics', [problem_code/2, problem_diagnostic/6]).
:- use_module(library(assoc), [get_assoc/3]).
:- use_module(library(lists), [member/2]).
:- use_module(library(prolog_wrap), [wrap_predicate/4]).

:- thread_local submission_module/1, cursor/2, loading/2, load_problem/3,
                halt_call/2, halted/2.
:- multifile user:message_hook/3, system:term_expansion/2, prolog:message//1.
:- dynamic system:term_expansion/2.

%!  compile_submission(+Source, -Output) is det.
%
%   Output has all errors and warnings of the loader: any error fails.
%   If the submission halts, this throws, and Output is in halted_reply/1.
compile_submission(Source, Output) :-
    absolute_file_name(Source, File, [access(read)]),
    checked_load(qcompile(dp_submission:File, [imports([])]), File, quiet, Problems),
    compile_reply(File, Problems, Output).

%!  halted_reply(-Output) is semidet.
%
%   The Output of compile_submission/2 if the submission has just halted it.
halted_reply(Output) :-
    retract(halted(File, Problems)),
    compile_reply(File, Problems, Output).

compile_reply(File, Problems, Output) :-
    diagnostics(File, Problems, Diagnostics),
    (   memberchk(problem(error, _, _), Problems)
    ->  Result = ["error", Diagnostics]
    ;   file_module(File, Module),
        atom_string(Module, Name),
        Result = ["ok", Name, Diagnostics]
    ),
    format_message(Result, Output).

load_qlf(Input, Output) :-
    parse_message(Input, [File, ModuleName]),
    stop,
    checked_load(load_files(dp_submission:File, [imports([])]), File, print, Problems),
    (   memberchk(problem(error, _, Error), Problems)
    ->  ( Error = worded(_, Text) -> true ; message_to_string(Error, Text) ),
        limit_text(Text, 10000, Bounded),
        Result = ["error", Bounded]
    ;   atom_string(Module, ModuleName),
        assertz(submission_module(Module)),
        Result = ["ok"]
    ),
    format_message(Result, Output).

load_submission(File) :-
    stop,
    load_files(dp_submission:File, [imports([])]),
    file_module(File, Module),
    assertz(submission_module(Module)).

file_module(File, Module) :-
    (   module_property(Declared, file(File))
    ->  Module = Declared
    ;   Module = dp_submission
    ).

%!  checked_load(:Goal, +File, +Mode, -Problems) is det.
%
%   Problems are the messages while Goal loads File, as
%   problem(Severity, Line, Message), errors first. With Mode `quiet`, they
%   aren't printed, too, which would count towards the output limit.
checked_load(Goal, File, Mode, Problems) :-
    setup_call_cleanup(
        assertz(loading(File, Mode), Ref),
        (   (   catch(call(Goal), Exception, load_exception(Exception, File))
            ->  true
            ;   load_problem(error, _, _)
            ->  true
            ;   note_problem(error, none, format("SWI-Prolog could not load the submission.", []))
            ),
            load_problems(Problems)
        ),
        ( erase(Ref), retractall(load_problem(_, _, _)), retractall(halt_call(_, _)) )).

load_problems(Problems) :-
    findall(problem(Severity, Line, Message),
            ( member(Severity, [error, warning]),
              load_problem(Severity, Line, Message) ),
            Problems).

%   SWI-Prolog throws unwind(_) again after its handler, so what was found has
%   to be kept for halted_reply/1.
load_exception(Exception, File) :-
    subsumes_term(unwind(_), Exception),
    !,
    (   halt_call(Status, Line)
    ->  note_problem(error, Line, halted(Status))
    ;   note_problem(error, none, Exception)
    ),
    load_problems(Problems),
    retractall(halted(_, _)),
    assertz(halted(File, Problems)).
load_exception(Exception, _) :-
    note_problem(error, none, Exception).

%   Notes where the submission calls halt, which the exception doesn't tell,
%   and then halts as usual.
:- initialization(wrap_predicate(system:halt(Status), dp_swipl_student, Halt,
                                 ( dp_swipl_student:note_halt(Status), Halt ))).

note_halt(Status) :-
    (   loading(File, _)
    ->  ( source_location(File, Line0) -> Line = Line0 ; Line = none ),
        retractall(halt_call(_, _)),
        assertz(halt_call(Status, Line))
    ;   true
    ).

%   SWI-Prolog's own text for this calls a missing predicate, which would end
%   up as another error. It's only needed for the line, though.
prolog:message(initialization(halt(_), _, _)) --> [].

user:message_hook(initialization(halt(Status), _, Path:Line), _, _) :-
    dp_swipl_student:loading(File, _),
    !,
    (   Path == File
    ->  retractall(dp_swipl_student:halt_call(_, _)),
        assertz(dp_swipl_student:halt_call(Status, Line))
    ;   true
    ).
% The loader can return success even when it reports a syntax error.
user:message_hook(Message, Severity, _) :-
    memberchk(Severity, [error, warning]),
    dp_swipl_student:loading(File, Mode),
    dp_swipl_student:message_line(Message, File, Line),
    (   dp_swipl_student:repeats_error(Message, Line)
    ->  true
    ;   dp_swipl_student:note_problem(Severity, Line, Message)
    ),
    Mode == quiet.

%   The loader would throw, which ends the load without telling the line.
system:term_expansion((:- include(File)), []) :-
    dp_swipl_student:loading(_, _),
    ground(File),
    \+ absolute_file_name(File, _, [file_type(prolog), access(read), file_errors(fail)]),
    print_message(error, error(existence_error(source_sink, File), _)).

%   A directive that throws also fails, which says nothing more.
repeats_error(goal_failed(directive, _), Line) :-
    Line \== none,
    load_problem(error, Line, _),
    !.

%   Messages can be about a file that the submission loads, too.
message_line(Message, File, Line) :-
    subsumes_term(error(syntax_error(_), file(_, _, _, _)), Message),
    !,
    Message = error(_, file(Path, Line0, _, _)),
    ( Path == File -> Line = Line0 ; Line = none ).
message_line(_, File, Line) :-
    ( source_location(File, Line0) -> Line = Line0 ; Line = none ).

max_diagnostics(50).

note_problem(Severity, Line, Message) :-
    findall(x, load_problem(Severity, _, _), Noted),
    length(Noted, Count),
    max_diagnostics(Max),
    (   Count < Max
    ->  worded(Message, Worded),
        assertz(load_problem(Severity, Line, Worded))
    ;   true
    ).

%   Wording a message can need the loader's state. The two that
%   problem_diagnostic/6 finds the places of stay as they are.
worded(Message, Message) :-
    (   subsumes_term(singletons(_, _), Message)
    ;   subsumes_term(error(syntax_error(_), file(_, _, _, _)), Message)
    ),
    !.
worded(halted(Status), worded(none, Text)) :-
    !,
    format(string(Text), "The submission called halt(~w) while it was compiling.", [Status]).
worded(Message, worded(Code, Text)) :-
    problem_code(Message, Code),
    message_to_string(Message, Text0),
    % The module of a submission that declares none.
    atomic_list_concat(Parts, 'dp_submission:', Text0),
    atomic_list_concat(Parts, Text1),
    limit_text(Text1, 10000, Text).

diagnostics(_, [], []) :- !.
diagnostics(File, Problems, Diagnostics) :-
    setup_call_cleanup(
        open(File, read, In, [encoding(utf8), newline(posix)]),
        read_string(In, _, Source),
        close(In)),
    split_string(Source, "\n", "", Lines),
    max_diagnostics(Max),
    findnsols(Max, Diagnostic,
              ( member(problem(Severity, Line, Message), Problems),
                problem_diagnostic(Severity, Message, Line, Source, Lines, Full),
                json_diagnostic(Full, Diagnostic) ),
              Diagnostics),
    !.

%   Without what isn't known.
json_diagnostic(Full, json(Fields)) :-
    limit_text(Full.message, 10000, Message),
    dict_pairs(Full.put(message, Message), _, Pairs),
    findall(Key=Value, ( member(Key-Value0, Pairs), Value0 \== null, json_value(Value0, Value) ),
            Fields).

json_value(_{line: Line, column: Column}, json([line=Line, column=Column])) :- !.
json_value(Value, Value).

step(Input, Output) :-
    parse_message(Input, Request),
    catch(student_request(Request, Reply),
          error(swipl_term_transfer(Reason), _),
          ( atom_string(Reason, Text),
            Reply = ["transfer_error", Text] )),
    format_message(Reply, Output).

student_request(["open", Tokens, Slots, SnapshotIds], ["opened", Id]) :-
    submission_module(Module),
    maplist(load_snapshot, SnapshotIds, Groups),
    decode_term(student, Groups, Tokens, Goal, Vars),
    maplist(binding_slot(Vars), Slots, Selected),
    append(Groups, Roots),
    flag(dp_swipl_cursor, Id, Id+1),
    engine_create(Result, student_query(Module:Goal, Roots, Selected, Result), Engine),
    assertz(cursor(Id, Engine)).
student_request(["next", Id], Reply) :-
    cursor(Id, Engine),
    !,
    catch((   engine_post(Engine, next, Answer)
          ->  Result = Answer
          ;   Result = exhausted
          ),
          Exception,
          Result = exception(Exception)),
    cursor_reply(Id, Result, Reply).
student_request(["close", Id], Reply) :-
    cursor(Id, Engine),
    setup_call_cleanup(
        true,
        catch((engine_post(Engine, close, closed), Reply = ["closed", Id]),
              Error,
              term_reply(Error, ["exception", Id], Reply)),
        close_cursor(Id)).
student_request(["fetch", Snapshot, Slot, Pattern, Slots], Reply) :-
    load_snapshot(Snapshot, Roots),
    nth0(Slot, Roots, Term),
    (   match_pattern(Pattern, Term, Captures)
    ->  maplist(binding_slot(Captures), Slots, Selected),
        % With no live captures, the original group needs no new snapshot.
        ( memberchk("live"-_, Selected) -> Previous = Roots ; Previous = [] ),
        answer_values(Previous, Selected, Tokens, Live, Detached),
        Reply = ["matched", Tokens, Live, Detached]
    ;   Reply = ["mismatch"]
    ).

binding_slot(Vars, [Slot, Mode], Mode-Value) :-
    get_assoc(Slot, Vars, Value).

% Resume at a yield to cut the goal within its own engine. Destroying a
% suspended engine runs cleanup but cannot return a cleanup exception.
student_query(Goal, Roots, Selected, Result) :-
    engine_fetch(Command),
    (   Command == close
    ->  Result = closed
    ;   call_cleanup(Goal, Det = last),
        (   var(Det)
        ->  engine_yield(answer(more, Roots, Selected)),
            engine_fetch(Next),
            Next == close,
            !,
            Result = closed
        ;   Result = answer(last, Roots, Selected)
        )
    ).

cursor_reply(Id, answer(Det, Roots, Bindings), Reply) :-
    (   Det == more
    ->  Status = "more"
    ;   close_cursor(Id),
        Status = "last"
    ),
    answer_values(Roots, Bindings, Tokens, Live, Detached),
    Reply = ["answer", Id, Status, Tokens, Live, Detached].
cursor_reply(Id, exhausted, ["exhausted", Id]) :-
    close_cursor(Id).
cursor_reply(Id, exception(Exception), Reply) :-
    close_cursor(Id),
    term_reply(Exception, ["exception", Id], Reply).

term_reply(Term, Prefix, Reply) :-
    encode_term(student, Term, Tokens),
    append(Prefix, [Tokens], Reply).

answer_values(Previous, Bindings, Tokens, Live, Detached) :-
    split_bindings(Bindings, Values, Kept, Copies),
    encode_term(student, Values, Tokens),
    append(Previous, Kept, Roots),
    save_snapshot(Roots, Live),
    save_snapshot(Copies, Detached).

split_bindings([], [], [], []).
split_bindings(["value"-Value|Bindings], [Value|Values], Live, Detached) :-
    split_bindings(Bindings, Values, Live, Detached).
split_bindings(["live"-Value|Bindings], Values, [Value|Live], Detached) :-
    split_bindings(Bindings, Values, Live, Detached).
split_bindings(["detached"-Value|Bindings], Values, Live, [Value|Detached]) :-
    split_bindings(Bindings, Values, Live, Detached).

close_cursor(Id) :-
    (   retract(cursor(Id, Engine))
    ->  engine_destroy(Engine)
    ;   true
    ).

stop :-
    retractall(submission_module(_)),
    finish_session.

finish_session :-
    forall(cursor(Id, _), close_cursor(Id)),
    clear_snapshots.
