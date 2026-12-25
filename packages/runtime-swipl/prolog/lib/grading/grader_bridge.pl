:- module(dp_swipl_grader,
          [ student_call/1, student_call/2, student_fetch/2, student_fetch/3, detach/2, rethrow_student/1,
            start/1, start_result/1,
            body_status/2, flush_closes/0, drain_closes/1, first/1, resume/2, stop/0,
            student_exception_diagnostic/2 ]).

:- use_module(library(error), [must_be/2]).
:- use_module('../shared/bridge_io').
:- use_module(bridge_term).
:- use_module(bridge_handles).
:- use_module(grader_verdict, [action_goal/2, finish_test/1, with_diagnostic/2]).

:- meta_predicate student_call(+, :), student_call_ignoring(+, :, +),
                  student_fetch(+, +, :), student_fetch_ignoring(+, +, :, +),
                  with_vm_handler(0, +, +),
                  start(0), start_result(1), body_status(0, -).
:- thread_local running_engine/1.

student_call(Goal) :-
    student_call(Goal, []).

student_call(Goal, QualifiedOptions) :-
    student_call_ignoring(Goal, QualifiedOptions, []).

student_call_ignoring(Goal, QualifiedOptions, Ignored) :-
    must_be(callable, Goal),
    strip_module(QualifiedOptions, Caller, Options),
    encode_term(goal, Goal, Tokens, Vars, Groups),
    operation_options(Options, on_exception, Handler, VmHandler, Transfer),
    transfer_slots(Transfer, Ignored, Vars, Slots, Selected),
    maplist(group_snapshot, Groups, Snapshots),
    with_vm_handler(
        ( exchange(["open", Tokens, Slots, Snapshots], ["opened", Id]),
          State = cursor(Id, open),
          setup_call_cleanup(
              true,
              answers(State, Selected, Groups, Caller, Handler),
              queue_close(State))
        ),
        Caller, VmHandler).

student_fetch(Handle, Pattern) :-
    student_fetch(Handle, Pattern, []).

student_fetch(Handle, Pattern, QualifiedOptions) :-
    student_fetch_ignoring(Handle, Pattern, QualifiedOptions, []).

student_fetch_ignoring(Handle, Pattern, QualifiedOptions, Ignored) :-
    handle_group(Handle, Slot, Group),
    Group = group(_, Snapshot, _),
    strip_module(QualifiedOptions, Caller, Options),
    encode_term(grader, Pattern, Tokens, Vars, _),
    operation_options(Options, on_mismatch, Mismatch, VmHandler, Transfer),
    transfer_slots(Transfer, Ignored, Vars, Slots, Selected),
    with_vm_handler(
        fetch_answer(Snapshot, Slot, Tokens, Slots, Selected, Group,
                     Pattern, Caller, Mismatch),
        Caller, VmHandler).

fetch_answer(Snapshot, Slot, Tokens, Slots, Selected, Group, Pattern, Caller, Mismatch) :-
    exchange(["fetch", Snapshot, Slot, Tokens, Slots], Reply),
    (   Reply = ["matched", Values, Live, Detached]
    ->  bind_answer(Selected, [Group], Values, Live, Detached)
    ;   Reply = ["mismatch"]
    ->  handle_mismatch(Mismatch, Caller, Pattern)
    ;   throw(error(swipl_term_protocol, _))
    ).

group_snapshot(group(_, Snapshot, _), Snapshot).

% Each operation supports VM-failure actions and one operation-specific
% handler. A fetch cannot run a student goal, so its ordinary failure is
% instead a mismatch.
operation_options(Options, Kind, Handler, VmHandler, Transfer) :-
    must_be(list, Options),
    partition(handler_option(Kind), Options, Handlers, Remaining),
    partition(handler_option(on_vm_failure), Remaining, Failures, Transfer),
    (   parse_handler(Kind, Handlers, Handler),
        parse_handler(on_vm_failure, Failures, VmHandler)
    ->  true
    ;   throw(error(domain_error(student_operation_options, Options), _))
    ).

parse_handler(_, [], none).
parse_handler(Kind, [Option], handler(Pattern, Goal)) :-
    compound_name_arguments(Option, _, Args),
    ( Args = [Action] ; Kind \== on_mismatch, Args = [Pattern, Action] ),
    action_goal(Action, Goal),
    callable(Goal).

handler_option(Name, Option) :-
    compound(Option),
    functor(Option, Name, Arity),
    memberchk(Arity, [1, 2]).

transfer_slots(Options, Ignored, Vars, Slots, Selected) :-
    maplist(check_transfer_option(Vars), Options),
    select_slots(Vars, Options, Ignored, 0, Slots, Selected).

check_transfer_option(Vars, Option) :-
    (   nonvar(Option),
        transfer_option(Option, Var, _),
        member_identical(Var, Vars)
    ->  true
    ;   throw(error(domain_error(student_transfer_option, Option), _))
    ).

transfer_option(ignore(Var), Var, "ignore").
transfer_option(handle(Var), Var, "live").
transfer_option(detached(Var), Var, "detached").

select_slots([], _, _, _, [], []).
select_slots([Var|Vars], Options, Ignored, Index, Slots, Selected) :-
    (   member_identical(Var, Ignored)
    ->  Unique = ["ignore"]
    ;   findall(Mode, (member(Option, Options), transfer_option(Option, V, Mode), V == Var), Modes),
        sort(Modes, Unique)
    ),
    (   Unique = ["ignore"]
    ->  Slots = Rest, Selected = Tail
    ;   (   Unique == []
        ->  Mode = "value"
        ;   Unique = [Mode]
        ->  true
        ;   throw(error(domain_error(student_transfer_modes, Unique), _))
        ),
        Slots = [[Index, Mode]|Rest], Selected = [Mode-Var|Tail]
    ),
    Next is Index + 1,
    select_slots(Vars, Options, Ignored, Next, Rest, Tail).

member_identical(Var, [First|Rest]) :-
    (   Var == First
    ->  true
    ;   member_identical(Var, Rest)
    ).

answers(State, Selected, Groups, Module, Handler) :-
    State = cursor(Id, _),
    exchange(["next", Id], Reply),
    (   Reply = ["answer", Id, "more", Tokens, Live, Detached]
    ->  ( bind_answer(Selected, Groups, Tokens, Live, Detached)
        ; answers(State, Selected, Groups, Module, Handler) )
    ;   nb_setarg(2, State, closed),
        terminal_answer(Reply, Id, Selected, Groups, Module, Handler)
    ).

terminal_answer(Reply, Id, Selected, Groups, Module, Handler) :-
    (   Reply = ["answer", Id, "last", Tokens, Live, Detached]
    ->  bind_answer(Selected, Groups, Tokens, Live, Detached)
    ;   Reply = ["exhausted", Id]
    ->  fail
    ;   Reply = ["exception", Id, Tokens]
    ->  decode_student_term(Tokens, Exception),
        handle_exception(Handler, Module, Exception)
    ;   throw(error(swipl_term_protocol, _))
    ).

handle_exception(Handler, Module, Exception) :-
    (   matching_handler(Handler, Exception, Goal)
    ->  student_exception_diagnostic(Exception, Diagnostic),
        with_diagnostic(Diagnostic, Module:Goal)
    ;   throw_student(Exception)
    ).

handle_mismatch(none, _, _) :- fail.
handle_mismatch(handler(_, Goal), Module, Pattern) :-
    term_preview(Pattern, Text),
    format(string(Diagnostic), 'The kept term did not match ~s.', [Text]),
    with_diagnostic(Diagnostic, Module:Goal).

student_exception_diagnostic(Exception, Diagnostic) :-
    term_preview(Exception, Text),
    format(string(Diagnostic), 'The student call threw ~s.', [Text]).

matching_handler(handler(Pattern, Goal), Reason, Goal) :-
    subsumes_term(Pattern, Reason),
    Pattern = Reason.

% Only a trusted transport reply can raise this control exception. Like the
% verdict token, the database reference cannot cross the student term codec.
with_vm_handler(Goal, Module, Handler) :-
    nb_getval(dp_swipl_vm_token, Token),
    catch(Goal, Token,
          ( nb_getval(dp_swipl_vm_failure, Reason),
            handle_vm_failure(Handler, Module, Reason)
          )).

handle_vm_failure(Handler, Module, Reason) :-
    (   matching_handler(Handler, Reason, Goal)
    ->  call(Module:Goal)
    ;   finish_test(fail)
    ).

rethrow_student(Exception) :-
    throw_student(Exception).

% Keep the exception term visible to ordinary Prolog catch/3. The compiled
% case runner checks the source of a throw before SWI unwinds this guard.
throw_student(Exception) :-
    setup_call_cleanup(
        nb_setval(dp_swipl_raising_student, true),
        throw(Exception),
        nb_delete(dp_swipl_raising_student)).

bind_answer(Selected, Groups, Tokens, Live, Detached) :-
    decode_student_term(Tokens, Bindings),
    widths(Groups, Selected, Previous, LiveWidth, DetachedWidth),
    (   Live == @(null)
    ->  true
    ;   merge_groups(Groups, Live, LiveWidth, LiveCell)
    ),
    (   Detached == @(null)
    ->  true
    ;   new_group(Detached, DetachedWidth, DetachedCell)
    ),
    bind_outputs(Selected, Bindings, LiveCell, Previous, DetachedCell, 0).

decode_student_term(Tokens, Term) :-
    catch(decode_term(grader, Tokens, Term),
          error(swipl_term_protocol, _),
          ( engine_yield(["invalid_reply", "Invalid term in SWI-Prolog student reply."]),
            receive_reply(_),
            throw(error(swipl_term_protocol, _))
          )).

widths(Groups, Selected, Previous, LiveWidth, DetachedWidth) :-
    foldl(add_width, Groups, 0, Previous),
    count_mode(Selected, "live", NewLive),
    count_mode(Selected, "detached", DetachedWidth),
    LiveWidth is Previous + NewLive.

add_width(group(_, _, Width), Total, Sum) :-
    Sum is Total + Width.

count_mode(Selected, Mode, Count) :-
    include(mode_is(Mode), Selected, Matching),
    length(Matching, Count).

mode_is(Mode, Mode-_).

bind_outputs([], [], _, _, _, _).
bind_outputs(["value"-Var|Selected], [Value|Bindings], Live, L, Detached, D) :-
    Var = Value,
    bind_outputs(Selected, Bindings, Live, L, Detached, D).
bind_outputs(["live"-Var|Selected], Bindings, Live, L, Detached, D) :-
    make_handle(Live, L, Var),
    Next is L+1,
    bind_outputs(Selected, Bindings, Live, Next, Detached, D).
bind_outputs(["detached"-Var|Selected], Bindings, Live, L, Detached, D) :-
    make_handle(Detached, D, Var),
    Next is D+1,
    bind_outputs(Selected, Bindings, Live, L, Detached, Next).

exchange(Request, Reply) :-
    flush_closes,
    relay(Request, Reply).

relay(Request, Reply) :-
    (   nb_current(dp_swipl_vm_failure, _)
    ->  throw_vm_failure
    ;   engine_yield(["call", Request]),
        receive_reply(Reply)
    ).

receive_reply(Reply) :-
    engine_fetch(Message),
    (   Message = ["vm_failure", Text]
    ->  atom_string(Reason, Text),
        nb_setval(dp_swipl_vm_failure, Reason),
        nb_setval(dp_swipl_closes, closes([], none)),
        throw_vm_failure
    ;   Message = ["grader_error", Text]
    ->  throw(error(grader_request_error(Text), _))
    ;   Reply = Message
    ).

throw_vm_failure :-
    nb_getval(dp_swipl_vm_token, Token),
    throw(Token).

% Yielding from a cleanup goal is prohibited. Queue cuts and exceptional
% exits and send the pending closes before the next request or final result.
queue_close(cursor(Id, open)) :-
    !,
    (   nb_current(dp_swipl_vm_failure, _)
    ->  true
    ;   nb_getval(dp_swipl_closes, closes(Ids, First)),
        nb_setval(dp_swipl_closes, closes([Id|Ids], First))
    ).
queue_close(cursor(_, closed)).

flush_closes :-
    drain_closes(Error),
    (   Error = exception(Exception)
    ->  throw_student(Exception)
    ;   Error = grader_error(Exception)
    ->  throw(Exception)
    ;   Error == vm_failure
    ->  finish_test(fail)
    ;   true
    ).

drain_closes(Error) :-
    % Cleanup runs innermost first. Restore that order after prepending.
    nb_getval(dp_swipl_closes, closes(Reversed, First)),
    reverse(Reversed, Ids),
    nb_setval(dp_swipl_closes, closes([], none)),
    nb_getval(dp_swipl_vm_token, Token),
    catch(drain_closes(Ids, First, Error),
          Token,
          Error = vm_failure).

drain_closes([], Error, Error).
drain_closes([Id|Ids], First, Error) :-
    % A rejected outgoing close has not reached the student. Retry it
    % without losing an earlier cleanup exception if the grader continues.
    catch(relay(["close", Id], Reply),
          error(grader_request_error(Text), Context),
          ( reverse([Id|Ids], Pending),
            nb_setval(dp_swipl_closes, closes(Pending, First)),
            Reply = grader_error(error(grader_request_error(Text), Context)) )),
    (   Reply = grader_error(Exception)
    ->  Error = grader_error(Exception)
    ;   (   Reply = ["closed", Id]
        ->  Next = First
        ;   close_error(Reply, Id, Exception),
            ( First == none -> Next = exception(Exception) ; Next = First )
        ),
        drain_closes(Ids, Next, Error)
    ).

close_error(["exception", Id, Tokens], Id, Exception) :-
    decode_student_term(Tokens, Exception).

start(Goal) :-
    start_result(run_goal(Goal)).

start_result(Goal) :-
    stop,
    flag(dp_swipl_handle_session, Session, Session+1),
    engine_create(Message, run(Goal, Session, Message), Engine),
    assertz(running_engine(Engine)).

run(Goal, Session, Message) :-
    setup_call_cleanup(
        recorda(dp_swipl_vm_token, true, Token),
        ( nb_setval(dp_swipl_vm_token, Token),
          run_session(Goal, Session, Message)
        ),
        erase(Token)).

run_session(Goal, Session, ["done", Result]) :-
    nb_setval(dp_swipl_closes, closes([], none)),
    start_handles(Session),
    catch(call(Goal, Result),
          Exception,
          (drain_closes(_), error_result(Exception, Result))).

run_goal(Goal, [Text]) :-
    body_status(Goal, Status),
    % Compiled cases drain closes in their own exception/attribution scope.
    flush_closes,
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
