:- module(dp_swipl_student,
          [ compile_submission/2, load_qlf/2, load_submission/1,
            step/2, finish_session/0, stop/0 ]).

:- use_module(bridge_io).
:- use_module(bridge_term).
:- use_module(bridge_handles, [save_snapshot/2, load_snapshot/2, clear_snapshots/0]).
:- use_module(library(assoc), [get_assoc/3]).

:- thread_local submission_module/1, cursor/2, loading/0, load_problem/1.
:- multifile user:message_hook/3.

compile_submission(Source, Output) :-
    absolute_file_name(Source, File, [access(read)]),
    checked_load(qcompile(dp_submission:File, [imports([])]), Error),
    (   Error == none
    ->  file_module(File, Module),
        atom_string(Module, Name),
        Result = ["ok", Name]
    ;   Result = ["error", Error]
    ),
    format_message(Result, Output).

load_qlf(Input, Output) :-
    parse_message(Input, [File, ModuleName]),
    stop,
    checked_load(load_files(dp_submission:File, [imports([])]), Error),
    (   Error == none
    ->  atom_string(Module, ModuleName),
        assertz(submission_module(Module)),
        Result = ["ok"]
    ;   Result = ["error", Error]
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

checked_load(Goal, Error) :-
    setup_call_cleanup(
        assertz(loading, Ref),
        (   ( catch(call(Goal), Exception, caught_load_error(Exception)) -> Succeeded = true
            ; Succeeded = false
            ),
            (   load_problem(Text)
            ->  Error = Text
            ;   Succeeded == true
            ->  Error = none
            ;   Error = "SWI-Prolog could not load the submission."
            )
        ),
        ( erase(Ref), retractall(load_problem(_)) )).

caught_load_error(Exception) :-
    message_to_string(Exception, Text),
    limit_text(Text, 10000, Bounded),
    assertz(load_problem(Bounded)).

% The loader can return success even when it reports a syntax error.
user:message_hook(Message, Kind, _) :-
    dp_swipl_student:note_load_problem(Kind, Message),
    fail.

note_load_problem(error, Message) :-
    loading,
    \+ load_problem(_),
    caught_load_error(Message).

step(Input, Output) :-
    parse_message(Input, Request),
    student_request(Request, Reply),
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
              term_reply(Id, Error, ["exception", Id], Reply)),
        close_cursor(Id)).
student_request(["fetch", Snapshot, Slot, Pattern, Slots], Reply) :-
    load_snapshot(Snapshot, Roots),
    nth0(Slot, Roots, Term),
    (   match_pattern(Pattern, Term, Captures)
    ->  maplist(binding_slot(Captures), Slots, Selected),
        % With no live captures, the original group needs no new snapshot.
        ( memberchk("live"-_, Selected) -> Previous = Roots ; Previous = [] ),
        catch((answer_values(Previous, Selected, Tokens, Live, Detached),
               Reply = ["matched", Tokens, Live, Detached]),
              error(swipl_term_transfer, _),
              Reply = ["fetch_error"])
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
    catch((answer_values(Roots, Bindings, Tokens, Live, Detached),
           Reply = ["answer", Id, Status, Tokens, Live, Detached]),
          error(swipl_term_transfer, _),
          (close_cursor(Id), Reply = ["transfer_error", Id])).
cursor_reply(Id, exhausted, ["exhausted", Id]) :-
    close_cursor(Id).
cursor_reply(Id, exception(Exception), Reply) :-
    close_cursor(Id),
    term_reply(Id, Exception, ["exception", Id], Reply).

term_reply(Id, Term, Prefix, Reply) :-
    catch(( encode_term(student, Term, Tokens),
            append(Prefix, [Tokens], Reply)
          ),
          error(swipl_term_transfer, _),
          (close_cursor(Id), Reply = ["transfer_error", Id])).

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
