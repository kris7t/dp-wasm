:- module(solution, []).
:- use_module(library(clpfd)).
:- dynamic cleaned/0.
:- dynamic hook_ran/0.

one(42).
tricky(ok).
tricky(_) :- fail.
choices(1).
choices(2).
alias(X, X).
watched(X) :- setup_call_cleanup(true, choices(X), assertz(cleaned)).

:- dynamic log_entry/1.
watch(Name) :- setup_call_cleanup(true, choices(_), assertz(log_entry(Name))).
logged(Names) :- findall(N, retract(log_entry(N)), Names).
throw_on_close(Name) :- setup_call_cleanup(true, choices(_), throw(Name)).

raises :- throw(dp_test_exception(3)).
raises_at_close(X) :- setup_call_cleanup(true, choices(X), throw(cleanup_problem)).

attributed(X) :- X in 1..5.
model(pair(X,Y)) :- X in 1..3, Y #= X+1.
with_attr(pair(X,X), pair(X,_)) :- put_attr(X, solution, marker).
attr_unify_hook(marker, _) :- assertz(hook_ran), fail.
fake_handle('$dp_handle'(_, 0)).

save(File, Text) :- setup_call_cleanup(open(File, write, S, [encoding(utf8)]), format(S, '~s', [Text]), close(S)).
restore(File, Text) :- read_file_to_string(File, Text, [encoding(utf8)]).
big_text(Text) :- format(string(Text), '~70000c', [120]).

terms(dp_test_atom, dp_test_functor(1, a), dp_test_new_atom, dp_test_functor(7),
      '$dp_unknown_atom'("collision")).
term_roundtrip(dp_test_new_atom, dp_test_functor(7), '$dp_unknown_atom'("collision")).

dict_known(report{key:X, 7:X, nested:Nested, tag:Tag, tail:Y}) :- dict_create(Nested, Tag, [key-Y]).
dict_unknown(dp_test_dict_tag{dp_test_dict_key:X, key:X, 7:[ok]}).
dict_unknown_key(report{dp_test_dict_key:5}).
dict_unknown_tag(dp_test_dict_tag{key:6}).
dict_collision('$dp_unknown_dict'(tag, [key-7])).
dict_model(model{first:X, second:X}, model{first:X, second:_}) :- put_attr(X, solution, marker).

list_value([1,2,3]).
large_list(N, List) :- length(List, N), maplist(=(0), List).
wide(N, Term) :- length(Args, N), maplist(=(a), Args), compound_name_arguments(Term, wide, Args).
deep(0, leaf) :- !.
deep(N, node(Inner)) :- Next is N-1, deep(Next, Inner).
