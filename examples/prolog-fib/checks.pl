:- module(fib_checks, [same_number/2]).

same_number(Actual, Expected) :-
    integer(Actual),
    Actual =:= Expected.
