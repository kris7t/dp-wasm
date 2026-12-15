:- use_module(library(clpfd)).

schedule(First, Second) :-
    [First, Second] ins 1..4,
    Second #= First + 1.
