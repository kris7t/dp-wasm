:- module(dp_swipl_term,
          [ encode_term/3, encode_term/5, decode_term/3, decode_term/5,
            match_pattern/3 ]).

:- use_module(library(assoc)).
:- use_module(library(pairs), [pairs_values/2]).
:- use_module(bridge_handles, [handle_group/3]).

% Match Grader.Term's limits in Elixir. Count the root at depth zero,
% including each list element, tail, dict tag, key and value as a child.
term_limits(10000, 1000000).

% Prefix tokens keep the JSON nesting fixed. All names travel as strings.
% One table of variable identities covers the whole term, including all
% of the bindings in an answer.
encode_term(Side, Term, Tokens) :-
    encode_term(Side, Term, Tokens, _, _).

encode_term(Side, Term, Tokens, Variables, Groups) :-
    ( acyclic_term(Term) -> true ; transfer_error(cyclic) ),
    new_index(VarIndex),
    new_index(GroupIndex),
    term_limits(MaxDepth, Budget),
    Depth is MaxDepth + 1,
    Spare is Budget - 1,
    (   phrase(encode(Term, Side, references(VarIndex, GroupIndex), Depth, Spare, _), Tokens)
    ->  finish_index(VarIndex, Variables),
        finish_index(GroupIndex, Groups)
    ;   transfer_error(unsupported)
    ).

% The parent has already counted this token. Reserve all children before
% descending so a nested list cannot consume the budget for its siblings.
encode(Term, Side, Refs, Depth, Rest, Left) -->
    { ( Depth > 0 -> true ; transfer_error(limit) ) },
    (   { var(Term) }
    ->  { ( attvar(Term) -> transfer_error(attributed_variable) ; true ),
          Refs = references(Variables, _),
          reference_id(Variables, Term, Id), Left = Rest },
        [["var", Id]]
    ;   { Side == goal, Term = '$dp_handle'(_, _) }
    ->  { Refs = references(_, Groups),
          handle_group(Term, Slot, Group),
          reference_id(Groups, Group, Id), Left = Rest },
        [["ref", Id, Slot]]
    ;   { Term == [] }
    ->  { Left = Rest }, [["nil"]]
    ;   { Term = [_|_] }
    ->  { list_length(Term, 0, Length),
          reserve(Length + 1, Rest, Spare), ChildDepth is Depth - 1 },
        [["list", Length]],
        encode_list(Length, Term, Side, Refs, ChildDepth, Spare, Left)
    ;   { string(Term) }
    ->  { Left = Rest }, [["string", Term]]
    ;   { number(Term) }
    ->  { number_string(Term, Text), Left = Rest }, [["number", Text]]
    ;   { grader_input(Side), Term = '$dp_unknown_atom'(Name) }
    ->  { string(Name), Left = Rest }, [["atom", Name]]
    ;   { atom(Term), blob(Term, text) }
    ->  { atom_string(Term, Name), Left = Rest }, [["atom", Name]]
    ;   { blob(Term, _) }
    ->  { transfer_error(blob) }
    ;   { dict_parts(Side, Term, Tag, Pairs) }
    ->  { length(Pairs, Count), reserve(2*Count + 1, Rest, Spare), ChildDepth is Depth - 1 },
        [["dict", Count]],
        encode(Tag, Side, Refs, ChildDepth, Spare, AfterTag),
        encode_pairs(Pairs, Side, Refs, ChildDepth, AfterTag, Left)
    ;   { compound_parts(Side, Term, Name, Args),
          length(Args, Arity), reserve(Arity, Rest, Spare),
          ChildDepth is Depth - 1
        },
        [["compound", Name, Arity]],
        encode_args(Args, Side, Refs, ChildDepth, Spare, Left)
    ).

reserve(Needed, Available, Spare) :-
    Spare is Available - Needed,
    ( Spare >= 0 -> true ; transfer_error(limit) ).

transfer_error(Reason) :-
    throw(error(swipl_term_transfer(Reason), _)).

% A flat (possibly improper) list occupies one structural level.
list_length(Term, Count, Length) :-
    (   nonvar(Term), Term = [_|Tail]
    ->  Next is Count + 1, list_length(Tail, Next, Length)
    ;   Length = Count
    ).

encode_list(0, Tail, Side, Refs, Depth, Budget, Left) -->
    !, encode(Tail, Side, Refs, Depth, Budget, Left).
encode_list(Count, [Head|Tail], Side, Refs, Depth, Budget, Left) -->
    encode(Head, Side, Refs, Depth, Budget, Rest),
    { Next is Count - 1 },
    encode_list(Next, Tail, Side, Refs, Depth, Rest, Left).

encode_args([], _, _, _, Budget, Budget) --> [].
encode_args([Arg|Args], Side, Refs, Depth, Budget, Left) -->
    encode(Arg, Side, Refs, Depth, Budget, Rest),
    encode_args(Args, Side, Refs, Depth, Rest, Left).

encode_pairs([], _, _, _, Budget, Budget) --> [].
encode_pairs([Key-Value|Pairs], Side, Refs, Depth, Budget, Left) -->
    encode(Key, Side, Refs, Depth, Budget, AfterKey),
    encode(Value, Side, Refs, Depth, AfterKey, Rest),
    encode_pairs(Pairs, Side, Refs, Depth, Rest, Left).

% Index by variable identity without binding variables in the original term.
% Reverse the collected variables once to get their order for slot selection. Updates
% to the private index are trailed; the keys remain unbound throughout encoding.
new_index(index(Empty, 0, [])) :- empty_assoc(Empty).

reference_id(Index, Value, Id) :-
    Index = index(Map, Next, Reversed),
    (   get_assoc(Value, Map, Id)
    ->  true
    ;   Id = Next,
        put_assoc(Value, Map, Id, Updated),
        Count is Next + 1,
        setarg(1, Index, Updated),
        setarg(2, Index, Count),
        setarg(3, Index, [Value|Reversed])
    ).

finish_index(index(_, _, Reversed), Values) :- reverse(Reversed, Values).

grader_input(grader).
grader_input(goal).

dict_parts(_, Term, Tag, Pairs) :-
    is_dict(Term),
    !,
    dict_pairs(Term, Tag, Pairs).
dict_parts(Side, '$dp_unknown_dict'(Tag, Pairs), Tag, Sorted) :-
    grader_input(Side),
    !,
    (   unknown_dict_pairs(Pairs, Sorted)
    ->  true
    ;   transfer_error(unsupported)
    ).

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
    term_limits(MaxDepth, MaxTerms),
    Depth is MaxDepth + 1,
    (   length(Tokens, Count), Count =< MaxTerms,
        phrase(decode(Term, decoding(Side, Groups, cache(Empty)), Depth, Empty, Variables), Tokens)
    ->  true
    ;   throw(error(swipl_term_protocol, _))
    ).

decode(Term, Context, Depth, Vars0, Vars) -->
    { Depth > 0 },
    [Token],
    decode_token(Token, Term, Context, Depth, Vars0, Vars).

decode_token(["var", Id], Var, _, _, Vars0, Vars) -->
    { (   get_assoc(Id, Vars0, Var)
      ->  Vars = Vars0
      ;   put_assoc(Id, Vars0, Var, Vars)
      )
    }.
decode_token(["ref", Id, Slot], Term, decoding(student, Groups, _), _, Vars, Vars) -->
    { nth0(Id, Groups, Roots), nth0(Slot, Roots, Term) }.
decode_token(["nil"], [], _, _, Vars, Vars) --> [].
decode_token(["string", Text], Text, _, _, Vars, Vars) --> [].
decode_token(["number", Text], Number, _, _, Vars, Vars) -->
    { catch(number_string(Number, Text), error(syntax_error(_), _), fail) }.
decode_token(["atom", Name], Atom, Context, _, Vars, Vars) -->
    { decode_atom(Context, Name, Atom) }.
decode_token(["list", Count], Term, Context, Depth, Vars0, Vars) -->
    { integer(Count), Count > 0, ChildDepth is Depth - 1 },
    decode_list(Count, Term, Context, ChildDepth, Vars0, Vars).
decode_token(["dict", Count], Term, Context, Depth, Vars0, Vars) -->
    { integer(Count), Count >= 0, ChildDepth is Depth - 1 },
    decode(Tag, Context, ChildDepth, Vars0, Vars1),
    decode_pairs(Count, Pairs, Context, ChildDepth, Vars1, Vars),
    { Context = decoding(Side, _, _), restore_dict(Side, Tag, Pairs, Term) }.
decode_token(["compound", Name, Arity], Term, Context, Depth, Vars0, Vars) -->
    { integer(Arity), Arity >= 0, ChildDepth is Depth - 1 },
    decode_args(Arity, Args, Context, ChildDepth, Vars0, Vars),
    { decode_compound(Context, Name, Arity, Args, Term) }.

decode_list(0, Tail, Context, Depth, Vars0, Vars) -->
    !, decode(Tail, Context, Depth, Vars0, Vars).
decode_list(Count, [Head|Tail], Context, Depth, Vars0, Vars) -->
    decode(Head, Context, Depth, Vars0, Vars1),
    { Next is Count - 1 },
    decode_list(Next, Tail, Context, Depth, Vars1, Vars).

decode_args(0, [], _, _, Vars, Vars) --> !, [].
decode_args(Count, [Arg|Args], Context, Depth, Vars0, Vars) -->
    decode(Arg, Context, Depth, Vars0, Vars1),
    { Next is Count - 1 },
    decode_args(Next, Args, Context, Depth, Vars1, Vars).

decode_pairs(0, [], _, _, Vars, Vars) --> !, [].
decode_pairs(Count, [Key-Value|Pairs], Context, Depth, Vars0, Vars) -->
    decode(Key, Context, Depth, Vars0, Vars1),
    decode(Value, Context, Depth, Vars1, Vars2),
    { Next is Count - 1 },
    decode_pairs(Next, Pairs, Context, Depth, Vars2, Vars).

% Dicts need native keys. An unknown atom in a key or tag cannot be
% interned on the grader side, so keep the dict's tag and sorted pairs in
% an opaque representation that can be sent back as a dict.
restore_dict(student, Tag, Pairs, Term) :-
    create_dict(Term, Tag, Pairs).
restore_dict(grader, Tag, Pairs, Term) :-
    (   \+ unknown_atom(Tag), maplist(native_key_pair, Pairs)
    ->  create_dict(Term, Tag, Pairs)
    ;   unknown_dict_pairs(Pairs, Sorted),
        Term = '$dp_unknown_dict'(Tag, Sorted)
    ).

create_dict(Term, Tag, Pairs) :-
    catch(dict_create(Term, Tag, Pairs), Error,
          (   ( Error = error(type_error(_, _), _) ; Error = error(duplicate_key(_), _) )
          ->  fail
          ;   throw(Error)
          )).

native_key_pair(Key-_) :-
    ( integer(Key) ; atom(Key) ; Key == [] ).

unknown_atom(Term) :-
    nonvar(Term),
    Term = '$dp_unknown_atom'(Name),
    string(Name).

unknown_dict_pairs(Pairs, Sorted) :-
    is_list(Pairs),
    maplist(keyed_pair, Pairs, Keyed),
    sort(1, @<, Keyed, Ordered),
    same_length(Keyed, Ordered),
    pairs_values(Ordered, Sorted),
    % Let SWI check native integer keys and their permitted range, even
    % when other keys have to remain text in the grader.
    include(native_key_pair, Pairs, Native),
    create_dict(_, _, Native).

keyed_pair(Key-Value, Identity-(Key-Value)) :-
    (   integer(Key)
    ->  Identity = Key
    ;   Key == []
    ->  Identity = nil
    ;   atom(Key), blob(Key, text)
    ->  atom_string(Key, Identity)
    ;   unknown_atom(Key), Key = '$dp_unknown_atom'(Identity)
    ).

decode_atom(decoding(student, _, _), Name, Atom) :-
    atom_string(Atom, Name).
decode_atom(decoding(grader, _, Cache), Name, Atom) :-
    Cache = cache(Known),
    (   get_assoc(Name, Known, Atom)
    ->  true
    ;   ( known_atom(Name, Existing) -> Atom = Existing
        ; Atom = '$dp_unknown_atom'(Name)
        ),
        put_assoc(Name, Known, Atom, Updated),
        setarg(1, Cache, Updated)
    ).

decode_compound(decoding(student, _, _), Name, _, Args, Term) :-
    atom_string(Functor, Name),
    compound_name_arguments(Term, Functor, Args).
decode_compound(decoding(grader, _, Cache), Name, Arity, Args, Term) :-
    (   reserved_functor(Name, Arity)
    ->  Term = '$dp_escaped_term'(Name, Args)
    ;   decode_atom(decoding(grader, [], Cache), Name, Functor),
        (   atom(Functor), current_functor(Functor, Arity)
        ->  compound_name_arguments(Term, Functor, Args)
        ;   Term = '$dp_unknown_functor'(Name, Args)
        )
    ).

known_atom(Name, Atom) :-
    current_atom(Atom),
    blob(Atom, text),
    atom_string(Atom, Existing),
    Existing == Name,
    !.

reserved_functor("$dp_unknown_atom", 1).
reserved_functor("$dp_unknown_functor", 2).
reserved_functor("$dp_unknown_dict", 2).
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
    ;   { Token = ["list", Count] }
    ->  match_list(Count, Term, Captures0, Captures)
    ;   { Token = ["dict", Count] }
    ->  { is_dict(Term), dict_pairs(Term, Tag, Pairs), length(Pairs, Count) },
        match(Tag, Captures0, Captures1),
        match_pairs(Count, Term, Captures1, Captures)
    ;   { decode_term(student, [Token], Literal),
          Literal == Term, Captures = Captures0 }
    ).

match_list(0, Tail, Captures0, Captures) -->
    !, match(Tail, Captures0, Captures).
match_list(Count, Term, Captures0, Captures) -->
    { nonvar(Term), Term = [Head|Tail], Next is Count - 1 },
    match(Head, Captures0, Captures1),
    match_list(Next, Tail, Captures1, Captures).

match_pairs(0, _, Captures, Captures) --> !, [].
match_pairs(Count, Term, Captures0, Captures) -->
    [Token],
    { decode_term(student, [Token], Key),
      native_key_pair(Key-_),
      get_dict(Key, Term, Value), Next is Count - 1 },
    match(Value, Captures0, Captures1),
    match_pairs(Next, Term, Captures1, Captures).

match_args(Index, Arity, Term, Captures0, Captures) -->
    (   { Index > Arity }
    ->  { Captures = Captures0 }
    ;   { arg(Index, Term, Arg), Next is Index + 1 },
        match(Arg, Captures0, Captures1),
        match_args(Next, Arity, Term, Captures1, Captures)
    ).
