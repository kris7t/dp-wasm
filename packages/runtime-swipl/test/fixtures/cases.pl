:- module(cases, []).
:- use_module(library(grader)).

det :- student_call(one(X)), X == 42.
qualified :- student_call(solution:one(X)), X == 42.
first_answer_only :- student_call(tricky(X)), X == ok.
all :- findall(X, student_call(choices(X)), Xs), Xs == [1, 2].
alias :- student_call(alias(X, Y)), var(X), X == Y.
ignored :- student_call(alias(X, Y), [ignore(Y)]), var(X), var(Y), X \== Y.
cut :- once(student_call(watched(X))), X == 1, student_call(cleaned).
exhausted :- student_call(fail).

throws :- catch(student_call(raises), dp_test_exception(3), true).
handler :- student_call(raises, [on_exception(Error, check_exception(Value, Error))]), Value == 3.
require_handler :- require(system:fail, check_exception(Value, dp_test_exception(3))), Value == 3.
check_exception(Value, dp_test_exception(Value)).
ignored_attributed :- student_call(attributed(X), [ignore(X)]), var(X).

handle_branches :-
    student_call(X = Y, [handle(X), handle(Y)]),
    findall(V-W-Y, (student_call((member(X, [1,2]), V = X)), student_fetch(Y, W)),
            [1-1-Saved1, 2-2-Saved2]),
    student_fetch(Saved1, 1), student_fetch(Saved2, 2), student_call((X == Y, var(Y))),
    \+ (student_call(X = 99), fail), student_call(var(Y)),
    once(student_call(member(X, [7,8]))), student_fetch(Y, 7).

handle_merge :-
    student_call(A = B, [handle(A), handle(B)]),
    student_call(C = D, [handle(C), handle(D)]),
    findall(B-D, student_call(A = C), [B1-D1]),
    student_call(B1 = 9), student_fetch(D1, 9), student_call((var(B), var(D), B \== D)),
    student_call(A = C), student_call(C = 17), student_fetch(B, 17), student_fetch(D, 17).

handle_chain :-
    student_call((A = a, var(B)), [handle(A), handle(B)]),
    student_call((C = c, var(D)), [handle(C), handle(D)]),
    student_call((E = e, var(F)), [handle(E), handle(F)]),
    student_call(D = B), student_call(F = B), student_call(D = 9),
    student_call(Values = [A,B,C,D,E,F]), Values == [a,9,c,9,e,9].

handle_detach :-
    student_call((A = B, B = C), [handle(A), detached(B), detached(C)]),
    student_call(B = 3), student_fetch(C, 3), student_call(var(A)),
    detach(A, Copy), student_call(Copy = 4), student_fetch(Copy, 4), student_call(var(A)).

handle_clpfd :-
    student_call(model(M), [handle(M)]),
    student_fetch(M, pair(L,R), [handle(L), handle(R)]),
    student_call(clpfd:fd_dom(L, Dom)), Dom == '..'(1,3),
    student_call(L = 2), student_fetch(R, 3), student_fetch(M, pair(2,3)).

handle_cycle :-
    student_call(A = node(A), [handle(A)]),
    student_fetch(A, node(B), [handle(B)]), student_call(same_term(A, B)).

handle_fetch :-
    student_call(with_attr(A,B), [handle(A), handle(B)]),
    student_fetch(A, pair(X,X), [handle(X)]),
    \+ student_fetch(B, pair(Y,Y), [handle(Y)]),
    student_fetch(A, pair(_,_)), \+ student_fetch(A, pair(1,_)),
    student_call(\+ hook_ran), student_call(var(X)).

escaped_handle :- student_call(fake_handle(X)),
                  X = '$dp_escaped_term'("$dp_handle", [Var, 0]), var(Var),
                  student_call(fake_handle(X)).

file_io :- student_call(save("/notes.txt", "árvíz 🌻")),
           student_call(restore("/notes.txt", Text)),
           Text == "árvíz 🌻".
big_reply :- student_call(big_text(_Text)).

terms :- student_call(terms(A, B, C, D, E)),
         A == dp_test_atom, B == dp_test_functor(1, a),
         C == '$dp_unknown_atom'("dp_test_new_atom"),
         D == '$dp_unknown_functor'("dp_test_functor", [7]),
         E == '$dp_escaped_term'("$dp_unknown_atom", ["collision"]),
         \+ (current_atom(Atom), atom_string(Atom, Text), Text == "dp_test_new_atom"),
         student_call(term_roundtrip(C, D, E)).

dicts :- student_call(dict_known(D)),
         D = report{key:A, 7:B, nested:N, tag:T, tail:C},
         dict_pairs(N, NTag, [key-E]), var(A), A == B, var(C), C == E, var(T), T == NTag,
         student_call(dict_known(D)).

unknown_dicts :- student_call(dict_unknown(D)),
         D = '$dp_unknown_dict'('$dp_unknown_atom'("dp_test_dict_tag"), [7-[ok], '$dp_unknown_atom'("dp_test_dict_key")-A, key-B]),
         var(A), A == B, student_call(dict_unknown(D)),
         student_call(dict_unknown_key(K)),
         K == '$dp_unknown_dict'(report, ['$dp_unknown_atom'("dp_test_dict_key")-5]), student_call(dict_unknown_key(K)),
         student_call(dict_unknown_tag(T)),
         T == '$dp_unknown_dict'('$dp_unknown_atom'("dp_test_dict_tag"), [key-6]), student_call(dict_unknown_tag(T)),
         student_call(dict_collision(C)),
         C == '$dp_escaped_term'("$dp_unknown_dict", [tag, [key-7]]), student_call(dict_collision(C)),
         \+ (current_atom(Atom), atom_string(Atom, Text), memberchk(Text, ["dp_test_dict_tag", "dp_test_dict_key"])).

handle_dict :- student_call(dict_model(H,J), [handle(H), handle(J)]),
         student_fetch(H, model{first:X, second:X}, [handle(X)]),
         \+ student_fetch(J, model{first:Y, second:Y}, [handle(Y)]),
         \+ student_fetch(H, model{first:1, second:_}), \+ student_fetch(H, model{first:_}),
         \+ student_fetch(H, other{first:_, second:_}),
         student_call((var(X), \+ hook_ran)).

handle_list :- student_call(list_value(H), [handle(H)]),
         student_fetch(H, [1|Tail], [handle(Tail)]), student_fetch(Tail, [2,3]).

large_terms :- student_call(large_list(12000,List)), length(List,12000),
         functor(_,wide,100), student_call(wide(100,Wide)), compound_name_arity(Wide,wide,100),
         student_call(deep(9999,Deep)), student_call(deep(9999,Deep)).
