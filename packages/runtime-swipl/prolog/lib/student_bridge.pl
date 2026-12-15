:- module(dp_swipl_student,
          [ compile_submission/2, load_qlf/2, load_submission/1,
            step/2, finish_session/0, stop/0 ]).

:- use_module(bridge_io).
:- use_module(bridge_term).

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

student_request(["open", Tokens, Slots], ["opened", Id]) :-
    submission_module(Module),
    decode_term(student, Tokens, Goal),
    term_variables(Goal, Vars),
    maplist(binding_slot(Vars), Slots, Selected),
    flag(dp_swipl_cursor, Id, Id+1),
    engine_create(answer(Det, Selected),
                  call_cleanup(Module:Goal, Det = last),
                  Engine),
    assertz(cursor(Id, Engine)).
student_request(["next", Id], Reply) :-
    cursor(Id, Engine),
    !,
    catch((   engine_next(Engine, Answer)
          ->  Result = Answer
          ;   Result = exhausted
          ),
          Exception,
          Result = exception(Exception)),
    cursor_reply(Id, Result, Reply).
student_request(["close", Id], ["closed", Id]) :-
    close_cursor(Id).

binding_slot(Vars, Slot, Value) :-
    nth0(Slot, Vars, Value).

cursor_reply(Id, answer(Det, Bindings), Reply) :-
    (   var(Det)
    ->  Status = "more"
    ;   close_cursor(Id),
        Status = "last"
    ),
    term_reply(Id, Bindings, ["answer", Id, Status], Reply).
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

close_cursor(Id) :-
    (   retract(cursor(Id, Engine))
    ->  engine_destroy(Engine)
    ;   true
    ).

stop :-
    retractall(submission_module(_)),
    finish_session.

finish_session :-
    forall(cursor(Id, _), close_cursor(Id)).
