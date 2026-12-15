:- use_module(library(grader)).
:- use_module('./checks.pl', [same_number/2]).

test(fib(N), [forall(member(N, [0, 1, 7, 12])),
              prepare(fib_reference:expected(N, Expected)),
              true(same_number(Actual, Expected)),
              required(true)]) :-
    student_call(fib(N, Actual)).

test(negative, [fail]) :-
    student_call(fib(-1, _)).
