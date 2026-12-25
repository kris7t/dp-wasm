:- use_module(library(plunit)).

:- begin_tests(student_session, [setup(load_source), cleanup(dp_swipl_student:stop)]).

:- use_module(library(assoc)).
:- use_module(library(clpfd)).
:- use_module(library(pairs), [pairs_keys/2, pairs_keys_values/3]).
:- use_module(library(random)).
:- use_module(property).
:- use_module(source, [take_events/1]).
:- use_module('../lib/shared/bridge_io').
:- use_module('../lib/grading/bridge_term').
:- use_module('../lib/grading/bridge_handles', [load_snapshot/2]).
:- use_module('../lib/grading/grader_bridge', [start/1, student_call/1, student_call/2,
                                       student_fetch/2, detach/2]).
:- use_module('../lib/grading/student_bridge', []).

load_source :-
    module_property(test_submission, file(File)),
    dp_swipl_student:load_submission(File).

reset_session :-
    dp_swipl_grader:stop,
    dp_swipl_student:finish_session,
    take_events(_).

request(Request, Reply) :-
    format_message(Request, Input),
    dp_swipl_student:step(Input, Output),
    parse_message(Output, Reply).

% Run both ends of a grader call. Only JSON messages cross between engines.
relay(Message, Result) :-
    parse_message(Message, Step),
    (   Step = ["call", Request]
    ->  request(Request, Reply),
        format_message(Reply, Input),
        dp_swipl_grader:resume(Input, Next),
        relay(Next, Result)
    ;   Step = ["done", Result]
    ).

% Random operations on handles, checked against a model of variable
% identity that knows nothing of snapshots or slot offsets.
test(handles_follow_a_variable_sharing_model, [forall(trial(_Seed)), cleanup(reset_session)]) :-
    random_between(2, 12, N),
    length(Ops, N),
    maplist(random_op, Ops),
    start(run_model(Ops)),
    dp_swipl_grader:first(Message),
    relay(Message, Result),
    (   Result == ["passed"]
    ->  true
    ;   format(user_error, "Operations: ~q~nResult: ~q~n", [Ops, Result]),
        fail
    ),
    assertion(\+ dp_swipl_student:cursor(_, _)).

random_op(op(Kind, Left, Right, Value)) :-
    random_member(Kind, [merge, bind, detach, branch, cut, fetch]),
    random_between(0, 12, Left),
    random_between(0, 12, Right),
    random_between(0, 3, Value).

% The model maps each handle to its class, and a class to its value once
% bound. A handle starts its own class; a detached copy starts a new class
% keyed by its index, which no other class has used.
run_model(Ops) :-
    length(Handles0, 3),
    maplist(new_handle, Handles0),
    numlist(0, 2, Classes0),
    empty_assoc(Values0),
    foldl(step, Ops, model(Handles0, Classes0, Values0), model(Handles, Classes, Values)),
    student_call(Out = Handles),
    sort(Classes, Keys),
    pairs_keys_values(Fresh, Keys, _),
    maplist(expected_value(Fresh, Values), Classes, Expected),
    Out =@= Expected.

new_handle(Handle) :-
    student_call(var(Handle), [handle(Handle)]).

step(op(Kind, Left, Right, Value), Model0, Model) :-
    Model0 = model(Handles, Classes, _),
    length(Handles, Count),
    I is Left mod Count,
    J is Right mod Count,
    nth0(I, Handles, A),
    nth0(J, Handles, B),
    nth0(I, Classes, X),
    nth0(J, Classes, Y),
    step(Kind, A-X, B-Y, Value, Model0, Model).

step(merge, A-X, B-Y, _, model(Handles, Classes, Values), Model) :-
    (   get_assoc(X, Values, V), get_assoc(Y, Values, W), V \== W
    ->  \+ student_call(A = B),
        Model = model(Handles, Classes, Values)
    ;   student_call(A = B),
        maplist(rename_class(Y, X), Classes, Merged),
        ( get_assoc(Y, Values, V) -> put_assoc(X, Values, V, Joined) ; Joined = Values ),
        Model = model(Handles, Merged, Joined)
    ).
step(detach, A-X, _, _, model(Handles, Classes, Values), model(More, Classes1, Values1)) :-
    length(Handles, New),
    detach(A, Copy),
    append(Handles, [Copy], More),
    append(Classes, [New], Classes1),
    ( get_assoc(X, Values, V) -> put_assoc(New, Values, V, Values1) ; Values1 = Values ).
step(bind, A-X, _, V, Model0, Model) :-
    bind(student_call(A = V), X, V, Model0, Model).
step(cut, A-X, _, V, Model0, Model) :-
    bind(once(student_call(member(A, [V, V]))), X, V, Model0, Model).
step(branch, A-_, B-_, V, Model, Model) :-
    \+ ( student_call(A = B), student_call(A = V), fail ).
step(fetch, A-X, _, _, Model, Model) :-
    Model = model(_, _, Values),
    ( get_assoc(X, Values, V) -> student_fetch(A, V) ; student_fetch(A, _) ).

bind(Goal, X, V, model(Handles, Classes, Values), model(Handles, Classes, Values1)) :-
    (   get_assoc(X, Values, Old)
    ->  ( Old == V -> call(Goal) ; \+ call(Goal) ),
        Values1 = Values
    ;   call(Goal),
        put_assoc(X, Values, V, Values1)
    ).

rename_class(From, To, Class, Renamed) :-
    ( Class == From -> Renamed = To ; Renamed = Class ).

expected_value(Fresh, Values, Class, Value) :-
    ( get_assoc(Class, Values, Value) -> true ; memberchk(Class-Value, Fresh) ).

open_source(Tag, Items, Id) :-
    encode_term(goal, source(Tag, Items, _), Tokens),
    request(["open", Tokens, [[0,"live"]], []], ["opened", Id]).

% Read a random interleaving of both prefixes. Each next must advance
% just its own engine, and the final answer must run cleanup immediately.
read_item(Tag, Snapshot-Value, Before, After) :-
    get_dict(Tag, Before, cursor(Id, [Value|Tail], Started)),
    ( Tail == [] -> Status = "last", End = [stop(Tag)] ; Status = "more", End = [] ),
    request(["next", Id], ["answer", Id, Status, [["nil"]], Snapshot, @(null)]),
    ( Started == true -> Events = [read(Tag, Value)|End]
    ; Events = [start(Tag),read(Tag, Value)|End]
    ),
    take_events(Actual),
    assertion(Actual == Events),
    put_dict(Tag, Before, cursor(Id, Tail, true), After).

test(interleaved_cursors, [forall(trial(_Seed)), cleanup(reset_session)]) :-
    random_between(2, 16, N),
    length(Items, N),
    maplist(random_between(-10, 10), Items),
    open_source(left, Items, A),
    open_source(right, Items, B),
    assertion(A \== B),
    take_events([]),
    Last is N - 1,
    random_between(1, Last, L),
    random_between(1, Last, R),
    length(Left, L), maplist(=(left), Left),
    length(Right, R), maplist(=(right), Right),
    append(Left, Right, Both),
    random_permutation(Both, Schedule),
    Initial = cursors{left:cursor(A, Items, false), right:cursor(B, Items, false)},
    foldl(read_item, Schedule, Prefix, Initial, After),
    request(["close", A], ["closed", A]),
    take_events([stop(left)]),
    assertion(\+ request(["next", A], _)),
    Count is N - R,
    length(Rest, Count), maplist(=(right), Rest),
    foldl(read_item, Rest, Suffix, After, _),
    assertion(\+ request(["next", B], _)),
    take_events([]),
    append(Prefix, Suffix, Kept),
    pairs_keys(Kept, Ids),
    sort(Ids, Unique),
    assertion(same_length(Ids, Unique)),
    forall(member(Snapshot-Value, Kept),
           ( number_string(Value, Text),
             request(["fetch", Snapshot, 0, [["var",0]], [[0,"value"]]],
                     ["matched", [["list",1],["number",Text],["nil"]], @(null), @(null)])
           )),
    dp_swipl_student:finish_session,
    assertion(\+ load_snapshot(_, _)).

test(snapshot_aliases_and_domains, [forall(trial(_Seed)), cleanup(reset_session)]) :-
    random_between(2, 1000, Max),
    random_between(1, Max, Value),
    encode_term(goal, constrained(Max, _, _, _), Tokens),
    Slots = [[0,"live"], [1,"live"], [2,"detached"]],
    request(["open", Tokens, Slots, []], ["opened", Id]),
    request(["next", Id], ["answer", Id, "last", [["nil"]], Live, Detached]),
    assertion(Live \== Detached),
    load_snapshot(Live, [X, Pair]),
    assertion(Pair == pair(X, X)),
    fd_dom(X, Domain),
    assertion(Domain == 1..Max),
    X = Value,
    assertion(Pair == pair(Value, Value)),
    load_snapshot(Detached, [Copy]),
    load_snapshot(Live, [Fresh, FreshPair]),
    assertion(FreshPair == pair(Fresh, Fresh)),
    assertion(Copy \== Fresh),
    fd_dom(Copy, Domain),
    fd_dom(Fresh, Domain).

:- end_tests(student_session).
