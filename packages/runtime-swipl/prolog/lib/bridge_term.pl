:- module(dp_swipl_term,
          [ encode_term/3, encode_term/5, decode_term/3, decode_term/5,
            match_pattern/3 ]).

:- use_module(library(assoc)).
:- use_module(bridge_handles, [handle_group/3]).

% Prefix tokens keep the JSON nesting fixed. All names travel as strings.
% One table of variable identities covers the whole term, including all
% of the bindings in an answer.
encode_term(Side, Term, Tokens) :-
    encode_term(Side, Term, Tokens, _, _).

encode_term(Side, Term, Tokens, Variables, Groups) :-
    (   acyclic_term(Term),
        phrase(encode(Term, Side, references(Variables, Groups), 64, 4096, _), Tokens)
    ->  close_list(Variables),
        close_list(Groups)
    ;   throw(error(swipl_term_transfer, _))
    ).

encode(Term, Side, Refs, Depth, Budget, Left) -->
    { Depth > 0, Budget > 0, Rest is Budget - 1 },
    (   { var(Term) }
    ->  { \+ attvar(Term), Refs = references(Variables, _),
          reference_id(Variables, Term, 0, Id), Left = Rest },
        [["var", Id]]
    ;   { Side == goal, Term = '$dp_handle'(_, _) }
    ->  { Refs = references(_, Groups),
          handle_group(Term, Slot, Group),
          reference_id(Groups, Group, 0, Id), Left = Rest },
        [["ref", Id, Slot]]
    ;   { Term == [] }
    ->  { Left = Rest }, [["nil"]]
    ;   { string(Term) }
    ->  { Left = Rest }, [["string", Term]]
    ;   { number(Term) }
    ->  { number_string(Term, Text), Left = Rest }, [["number", Text]]
    ;   { grader_input(Side), Term = '$dp_unknown_atom'(Name) }
    ->  { string(Name), Left = Rest }, [["atom", Name]]
    ;   { atom(Term), blob(Term, text) }
    ->  { atom_string(Term, Name), Left = Rest }, [["atom", Name]]
    ;   { compound_parts(Side, Term, Name, Args),
          length(Args, Arity), between(1, 64, Arity),
          ChildDepth is Depth - 1
        },
        [["compound", Name, Arity]],
        encode_args(Args, Side, Refs, ChildDepth, Rest, Left)
    ).

encode_args([], _, _, _, Budget, Budget) --> [].
encode_args([Arg|Args], Side, Variables, Depth, Budget, Left) -->
    encode(Arg, Side, Variables, Depth, Budget, Rest),
    encode_args(Args, Side, Variables, Depth, Rest, Left).

% The lists stay open while encoding. Assign IDs in wire traversal order,
% so a handle's private variables never occupy an output slot.
reference_id(Entries, Value, Index, Id) :-
    (   var(Entries)
    ->  Entries = [Value|_], Id = Index
    ;   Entries = [Candidate|Rest],
        (   Candidate == Value
        ->  Id = Index
        ;   Next is Index + 1,
            reference_id(Rest, Value, Next, Id)
        )
    ).

close_list(List) :-
    (   var(List)
    ->  List = []
    ;   List = [_|Rest],
        close_list(Rest)
    ).

grader_input(grader).
grader_input(goal).

compound_parts(Side, '$dp_unknown_functor'(Name, Args), Name, Args) :-
    grader_input(Side),
    !,
    string(Name),
    is_list(Args).
compound_parts(Side, '$dp_escaped_term'(Name, Args), Name, Args) :-
    grader_input(Side),
    !,
    string(Name),
    is_list(Args).
compound_parts(_, Term, Name, Args) :-
    compound(Term),
    \+ is_dict(Term),
    compound_name_arguments(Term, Functor, Args),
    atom_string(Functor, Name).

decode_term(Side, Tokens, Term) :-
    decode_term(Side, [], Tokens, Term, _).

decode_term(Side, Groups, Tokens, Term, Variables) :-
    empty_assoc(Empty),
    (   phrase(decode(Term, decoding(Side, Groups), 64, Empty, Variables), Tokens)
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
decode_token(["ref", Id, Slot], Term, decoding(student, Groups), _, Vars, Vars) -->
    { nth0(Id, Groups, Roots), nth0(Slot, Roots, Term) }.
decode_token(["nil"], [], _, _, Vars, Vars) --> [].
decode_token(["string", Text], Text, _, _, Vars, Vars) --> [].
decode_token(["number", Text], Number, _, _, Vars, Vars) -->
    { catch(number_string(Number, Text), error(syntax_error(_), _), fail) }.
decode_token(["atom", Name], Atom, decoding(Side, _), _, Vars, Vars) -->
    { decode_atom(Side, Name, Atom) }.
decode_token(["compound", Name, Arity], Term, Context, Depth, Vars0, Vars) -->
    { length(Args, Arity), ChildDepth is Depth - 1 },
    decode_args(Args, Context, ChildDepth, Vars0, Vars),
    { Context = decoding(Side, _), decode_compound(Side, Name, Arity, Args, Term) }.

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
reserved_functor("$dp_handle", 2).

% Pattern matching reads the stored graph without binding any of its
% variables. An assoc stores captures, including variable identities
% for repeated occurrences of a pattern variable.
match_pattern(Tokens, Term, Captures) :-
    empty_assoc(Empty),
    phrase(match(Term, Empty, Captures), Tokens).

match(Term, Captures0, Captures) -->
    [Token],
    (   { Token = ["var", Id] }
    ->  { (   get_assoc(Id, Captures0, Previous)
          ->  Previous == Term, Captures = Captures0
          ;   put_assoc(Id, Captures0, Term, Captures)
          )
        }
    ;   { Token = ["compound", Name, Arity] }
    ->  { compound(Term), \+ is_dict(Term),
          compound_name_arity(Term, Functor, Arity), atom_string(Functor, Name)
        },
        match_args(1, Arity, Term, Captures0, Captures)
    ;   { decode_term(student, [Token], Literal),
          Literal == Term, Captures = Captures0 }
    ).

match_args(Index, Arity, Term, Captures0, Captures) -->
    (   { Index > Arity }
    ->  { Captures = Captures0 }
    ;   { arg(Index, Term, Arg), Next is Index + 1 },
        match(Arg, Captures0, Captures1),
        match_args(Next, Arity, Term, Captures1, Captures)
    ).
