:- module(fib_reference, [expected/2]).

expected(N, Result) :-
    fib_acc(N, 0, 1, Result).

fib_acc(0, Current, _, Current) :- !.
fib_acc(N, Current, Next, Result) :-
    Remaining is N - 1,
    Sum is Current + Next,
    fib_acc(Remaining, Next, Sum, Result).
