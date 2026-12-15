:- module(dp_swipl_term, [encode_term/3, decode_term/3]).

:- use_module(library(assoc)).

% Prefix tokens keep the JSON nesting fixed. All names travel as strings.
% One table of variable identities covers the whole term, including all
% of the bindings in an answer.
encode_term(Side, Term, Tokens) :-
    (   acyclic_term(Term),
        term_variables(Term, Variables),
        phrase(encode(Term, Side, Variables, 64, 4096, _), Tokens)
    ->  true
    ;   throw(error(swipl_term_transfer, _))
    ).

encode(Term, Side, Variables, Depth, Budget, Left) -->
    { Depth > 0, Budget > 0, Rest is Budget - 1 },
    (   { var(Term) }
    ->  { \+ attvar(Term), variable_id(Variables, Term, 0, Id), Left = Rest },
        [["var", Id]]
    ;   { Term == [] }
    ->  { Left = Rest }, [["nil"]]
    ;   { string(Term) }
    ->  { Left = Rest }, [["string", Term]]
    ;   { number(Term) }
    ->  { number_string(Term, Text), Left = Rest }, [["number", Text]]
    ;   { Side == grader, Term = '$dp_unknown_atom'(Name) }
    ->  { string(Name), Left = Rest }, [["atom", Name]]
    ;   { atom(Term), blob(Term, text) }
    ->  { atom_string(Term, Name), Left = Rest }, [["atom", Name]]
    ;   { compound_parts(Side, Term, Name, Args),
          length(Args, Arity), between(1, 64, Arity),
          ChildDepth is Depth - 1
        },
        [["compound", Name, Arity]],
        encode_args(Args, Side, Variables, ChildDepth, Rest, Left)
    ).

encode_args([], _, _, _, Budget, Budget) --> [].
encode_args([Arg|Args], Side, Variables, Depth, Budget, Left) -->
    encode(Arg, Side, Variables, Depth, Budget, Rest),
    encode_args(Args, Side, Variables, Depth, Rest, Left).

variable_id([Candidate|Rest], Var, Index, Id) :-
    (   Candidate == Var
    ->  Id = Index
    ;   Next is Index + 1,
        variable_id(Rest, Var, Next, Id)
    ).

compound_parts(grader, '$dp_unknown_functor'(Name, Args), Name, Args) :-
    !,
    string(Name),
    is_list(Args).
compound_parts(grader, '$dp_escaped_term'(Name, Args), Name, Args) :-
    !,
    string(Name),
    is_list(Args).
compound_parts(_, Term, Name, Args) :-
    compound(Term),
    \+ is_dict(Term),
    compound_name_arguments(Term, Functor, Args),
    atom_string(Functor, Name).

decode_term(Side, Tokens, Term) :-
    empty_assoc(Variables),
    (   phrase(decode(Term, Side, 64, Variables, _), Tokens)
    ->  true
    ;   throw(error(swipl_term_protocol, _))
    ).

decode(Term, Side, Depth, Vars0, Vars) -->
    { Depth > 0 },
    [Token],
    decode_token(Token, Term, Side, Depth, Vars0, Vars).

decode_token(["var", Id], Var, _, _, Vars0, Vars) -->
    { (   get_assoc(Id, Vars0, Var)
      ->  Vars = Vars0
      ;   put_assoc(Id, Vars0, Var, Vars)
      )
    }.
decode_token(["nil"], [], _, _, Vars, Vars) --> [].
decode_token(["string", Text], Text, _, _, Vars, Vars) --> [].
decode_token(["number", Text], Number, _, _, Vars, Vars) -->
    { number_string(Number, Text) }.
decode_token(["atom", Name], Atom, Side, _, Vars, Vars) -->
    { decode_atom(Side, Name, Atom) }.
decode_token(["compound", Name, Arity], Term, Side, Depth, Vars0, Vars) -->
    { length(Args, Arity), ChildDepth is Depth - 1 },
    decode_args(Args, Side, ChildDepth, Vars0, Vars),
    { decode_compound(Side, Name, Arity, Args, Term) }.

decode_args([], _, _, Vars, Vars) --> [].
decode_args([Arg|Args], Side, Depth, Vars0, Vars) -->
    decode(Arg, Side, Depth, Vars0, Vars1),
    decode_args(Args, Side, Depth, Vars1, Vars).

decode_atom(student, Name, Atom) :-
    atom_string(Atom, Name).
decode_atom(grader, Name, Atom) :-
    (   known_atom(Name, Existing)
    ->  Atom = Existing
    ;   Atom = '$dp_unknown_atom'(Name)
    ).

decode_compound(student, Name, _, Args, Term) :-
    atom_string(Functor, Name),
    compound_name_arguments(Term, Functor, Args).
decode_compound(grader, Name, Arity, Args, Term) :-
    (   reserved_functor(Name, Arity)
    ->  Term = '$dp_escaped_term'(Name, Args)
    ;   known_atom(Name, Functor), current_functor(Functor, Arity)
    ->  compound_name_arguments(Term, Functor, Args)
    ;   Term = '$dp_unknown_functor'(Name, Args)
    ).

known_atom(Name, Atom) :-
    current_atom(Atom),
    blob(Atom, text),
    atom_string(Atom, Existing),
    Existing == Name,
    !.

reserved_functor("$dp_unknown_atom", 1).
reserved_functor("$dp_unknown_functor", 2).
reserved_functor("$dp_escaped_term", 2).
