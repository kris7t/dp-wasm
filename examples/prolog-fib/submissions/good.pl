:- module(solution, [fib/2]).

fib(0, 0) :- !.
fib(1, 1) :- !.
fib(N, Result) :-
    N > 1,
    Previous is N - 1,
    Earlier is N - 2,
    fib(Previous, A),
    fib(Earlier, B),
    Result is A + B.
