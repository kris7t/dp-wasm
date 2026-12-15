:- module(dp_swipl_grader,
          [ student_call/1, student_call/2, start/1, start_result/1,
            body_status/2, first/1, resume/2, stop/0 ]).

:- use_module(library(error), [must_be/2]).
:- use_module(bridge_io).
:- use_module(bridge_term).

:- meta_predicate student_call(+, :), start(0), start_result(1), body_status(0, -).
:- thread_local running_engine/1.

student_call(Goal) :-
    student_call(Goal, []).

student_call(Goal, QualifiedOptions) :-
    must_be(callable, Goal),
    strip_module(QualifiedOptions, Caller, Options),
    term_variables(Goal, Vars),
    call_options(Options, Vars, Slots, Selected, Handler),
    encode_term(grader, Goal, Tokens),
    exchange(["open", Tokens, Slots], ["opened", Id]),
    State = cursor(Id, open),
    setup_call_cleanup(
        true,
        answers(State, Selected, Caller, Handler),
        queue_close(State)).

call_options(Options, Vars, Slots, Selected, Handler) :-
    must_be(list, Options),
    maplist(check_call_option(Vars), Options),
    (   selectchk(on_exception(Goal), Options, Rest)
    ->  (   memberchk(on_exception(_), Rest)
        ->  throw(error(domain_error(student_call_options, Options), _))
        ;   Handler = handler(Goal)
        )
    ;   Handler = none
    ),
    select_slots(Vars, Options, 0, Slots, Selected).

check_call_option(Vars, Option) :-
    (   nonvar(Option),
        (   Option = ignore(Var), member_identical(Var, Vars)
        ;   Option = on_exception(Handler), callable(Handler)
        )
    ->  true
    ;   throw(error(domain_error(student_call_option, Option), _))
    ).

select_slots([], _, _, [], []).
select_slots([Var|Vars], Options, Index, Slots, Selected) :-
    (   member(ignore(Ignored), Options), Ignored == Var
    ->  Slots = Rest, Selected = Tail
    ;   Slots = [Index|Rest], Selected = [Var|Tail]
    ),
    Next is Index + 1,
    select_slots(Vars, Options, Next, Rest, Tail).

member_identical(Var, [First|Rest]) :-
    (   Var == First
    ->  true
    ;   member_identical(Var, Rest)
    ).

answers(State, Selected, Module, Handler) :-
    State = cursor(Id, _),
    exchange(["next", Id], Reply),
    (   Reply = ["answer", Id, "more", Tokens]
    ->  decode_bindings(Tokens, Selected, Bindings),
        ( Selected = Bindings ; answers(State, Selected, Module, Handler) )
    ;   nb_setarg(2, State, closed),
        terminal_answer(Reply, Id, Selected, Module, Handler)
    ).

terminal_answer(Reply, Id, Selected, Module, Handler) :-
    (   Reply = ["answer", Id, "last", Tokens]
    ->  decode_bindings(Tokens, Selected, Bindings),
        Selected = Bindings
    ;   Reply = ["exhausted", Id]
    ->  fail
    ;   Reply = ["exception", Id, Tokens]
    ->  decode_term(grader, Tokens, Exception),
        (   Handler = handler(Goal)
        ->  catch(call(Module:Goal, Exception), Rethrown,
                  (   Rethrown =@= Exception
                  ->  throw_student(Rethrown)
                  ;   throw(Rethrown)
                  ))
        ;   throw_student(Exception)
        )
    ;   Reply = ["transfer_error", Id]
    ->  throw_student(error(student_term_transfer, _))
    ;   throw(error(swipl_term_protocol, _))
    ).

% Keep the exception term visible to ordinary Prolog catch/3. The compiled
% case runner checks the source of a throw before SWI unwinds this guard.
throw_student(Exception) :-
    setup_call_cleanup(
        nb_setval(dp_swipl_raising_student, true),
        throw(Exception),
        nb_delete(dp_swipl_raising_student)).

decode_bindings(Tokens, Selected, Bindings) :-
    decode_term(grader, Tokens, Bindings),
    (   is_list(Bindings), same_length(Selected, Bindings)
    ->  true
    ;   throw(error(swipl_term_protocol, _))
    ).

exchange(Request, Reply) :-
    flush_closes,
    relay(Request, Reply).

relay(Request, Reply) :-
    engine_yield(["call", Request]),
    engine_fetch(Reply).

% Yielding from a cleanup goal is prohibited. Queue cuts and exceptional
% exits and send the pending closes before the next request or final result.
queue_close(cursor(Id, open)) :-
    !,
    nb_getval(dp_swipl_closes, Ids),
    nb_setval(dp_swipl_closes, [Id|Ids]).
queue_close(cursor(_, closed)).

flush_closes :-
    nb_getval(dp_swipl_closes, Ids),
    nb_setval(dp_swipl_closes, []),
    maplist(flush_close, Ids).

flush_close(Id) :-
    relay(["close", Id], ["closed", Id]).

start(Goal) :-
    start_result(run_goal(Goal)).

start_result(Goal) :-
    stop,
    engine_create(Message, run(Goal, Message), Engine),
    assertz(running_engine(Engine)).

run(Goal, ["done", Result]) :-
    nb_setval(dp_swipl_closes, []),
    catch(call(Goal, Result), Exception, error_result(Exception, Result)),
    flush_closes.

run_goal(Goal, [Text]) :-
    body_status(Goal, Status),
    atom_string(Status, Text).

body_status(Goal, Status) :-
    (   call_cleanup(Goal, Det = true),
        ( var(Det) -> Status = nondeterministic ; Status = passed )
    ->  true
    ;   Status = failed
    ).

error_result(Exception, ["error", Text]) :-
    term_preview(Exception, Text).

first(Output) :-
    running_engine(Engine),
    next_message(Engine, Output).

resume(Input, Output) :-
    running_engine(Engine),
    parse_message(Input, Reply),
    engine_post(Engine, Reply),
    next_message(Engine, Output).

next_message(Engine, Output) :-
    engine_next(Engine, Message),
    format_message(Message, Output).

stop :-
    (   retract(running_engine(Engine))
    ->  engine_destroy(Engine)
    ;   true
    ).
