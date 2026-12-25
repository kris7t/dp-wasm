:- module(dp_swipl_io, [parse_message/2, format_message/2, term_preview/2, limit_text/3]).

:- use_module(library(json), [atom_json_term/3]).

% The Wasm host validates the JSON message shape before giving it to these
% predicates. In particular, it passes arrays only, so the JSON parser
% never interns student-supplied object keys in the grader.
parse_message(Text, Message) :-
    atom_json_term(Text, Message, [value_string_as(string)]).

format_message(Message, Text) :-
    atom_json_term(Text, Message, [as(string), width(0)]).

term_preview(Term, Text) :-
    term_string(Term, Full, [quoted(true), max_depth(8)]),
    limit_text(Full, 1000, Text).

limit_text(Text, Limit, Bounded) :-
    (   string(Text), string_length(Text, Length), Length > Limit
    ->  PrefixLength is Limit - 3,
        sub_string(Text, 0, PrefixLength, _, Prefix),
        string_concat(Prefix, "...", Bounded)
    ;   Bounded = Text
    ).
