:- use_module(library(grader)).

test(schedules, [true(Pairs == [1-2, 2-3, 3-4]), required(true)]) :-
    student_call(schedule(First, Second), [handle(First), handle(Second)]),
    findall(A-B,
            ( student_call((clpfd:labeling([], [First, Second]), A = First)),
              student_fetch(Second, B)
            ),
            Pairs),
    student_call((var(First), var(Second))).

test(independent_copy, [true(Domain == '..'(1, 3))]) :-
    student_call(schedule(First, _), [handle(First)]),
    detach(First, Copy),
    student_call(Copy = 2),
    student_fetch(Copy, 2),
    student_call(clpfd:fd_dom(First, Domain)).
