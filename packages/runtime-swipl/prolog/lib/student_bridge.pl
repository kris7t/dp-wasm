:- module(dp_swipl_student, [load_submission/1, step/0, stop/0]).

:- use_module(bridge_io).
:- use_module(bridge_term).

:- thread_local submission_module/1, cursor/2.

load_submission(File) :-
    stop,
    load_files(dp_submission:File, [imports([])]),
    (   module_property(Declared, file(File))
    ->  Module = Declared
    ;   Module = dp_submission
    ),
    assertz(submission_module(Module)).

step :-
    read_message('/dp-student-request.json', Request),
    student_request(Request, Reply),
    write_message('/dp-student-reply.json', Reply).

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
    forall(cursor(Id, _), close_cursor(Id)).
