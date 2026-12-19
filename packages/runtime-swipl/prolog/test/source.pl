:- module(test_submission, [source/3, constrained/4, take_events/1]).

:- use_module(library(clpfd)).

:- dynamic event/1.

% The two student engines share this log, including cleanup on cut.
source(Tag, Items, Item) :-
    setup_call_cleanup(
        assertz(event(start(Tag))),
        ( member(Item, Items), assertz(event(read(Tag, Item))) ),
        assertz(event(stop(Tag)))).

take_events(Events) :-
    findall(Event, retract(event(Event)), Events).

constrained(Max, X, pair(X, X), X) :-
    X in 1..Max.
