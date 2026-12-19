:- use_module(library(plunit)).

:- begin_tests(student_session, [setup(load_source), cleanup(dp_swipl_student:stop)]).

:- use_module(library(clpfd)).
:- use_module(library(pairs), [pairs_keys/2]).
:- use_module(library(random)).
:- use_module(property).
:- use_module(source, [take_events/1]).
:- use_module('../lib/bridge_io').
:- use_module('../lib/bridge_term').
:- use_module('../lib/bridge_handles', [load_snapshot/2]).
:- use_module('../lib/grader_bridge', [start/1, student_call/2, student_fetch/2]).
:- use_module('../lib/student_bridge', []).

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

test(mixed_transfer_modes, [forall(trial(_Seed)), cleanup(reset_session)]) :-
    random_between(4, 20, N),
    numlist(1, N, Values),
    length(Modes, N),
    maplist(random_mode, Modes),
    start(project(Modes, Values)),
    dp_swipl_grader:first(Message),
    relay(Message, Result),
    assertion(Result == ["passed"]).

random_mode(Mode) :-
    random_member(Mode, [value, ignore, handle, detached]).

project(Modes, Values) :-
    maplist(mode_option, Modes, Vars, All),
    exclude(==(default), All, Options),
    student_call(Vars = Values, Options),
    maplist(check_binding, Modes, Vars, Values).

mode_option(value, _, default).
mode_option(ignore, Var, ignore(Var)).
mode_option(handle, Var, handle(Var)).
mode_option(detached, Var, detached(Var)).

check_binding(value, Var, Value) :- Var == Value.
check_binding(ignore, Var, _) :- var(Var).
check_binding(handle, Var, Value) :- student_fetch(Var, Value).
check_binding(detached, Var, Value) :- student_fetch(Var, Value).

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
