:- use_module(library(plunit)).

:- begin_tests(transfer).

:- use_module(library(assoc)).
:- use_module(library(clpfd)).
:- use_module(library(random)).
:- use_module(library(random_terms)).
:- use_module(property).
:- use_module('../lib/grading/bridge_handles').
:- use_module('../lib/shared/bridge_io').
:- use_module('../lib/grading/bridge_term').

% random_term generates shared subterms and copies, including zero-arity
% compounds. Add open lists, dicts and sharing across the answer slots.
payload(Term) :-
    random_term(Term, [depth(4), w_cycle(0), w_var(30),
                       atoms([a, b, 'árvíz 🌻', '', '[]']),
                       functors([f, g, '$dp_handle', '$dp_unknown_atom',
                                 '$dp_unknown_dict', '$dp_unknown_functor',
                                 '$dp_escaped_term'])]).

answer([X, Tag{7:Term, key:[X,Term|Tail]}, '$dp_handle'(X, Term), Tag, Tail, Literals]) :-
    payload(Term),
    random_member(Tail, [[], end, _, X, Term]),
    random_between(0, 4, N),
    length(Literals, N),
    maplist(literal, Literals).

% random_term's numbers are small. Add text and numbers whose JSON encoding
% must keep them exact.
literal(Value) :-
    Max is 2**96,
    Min is -Max,
    random_between(Min, Max, Big),
    random_member(Value, [Big, -0.0, 5.0e-324, 1.7976931348623157e308, -1.5e-7, -7r3,
                          "árvíz 🌻", "", 'tűz 🌻']).

test(round_trip_preserves_variables_and_literal_markers, [forall(trial(_Seed))]) :-
    answer(Term),
    duplicate_term(Term, Original),
    term_variables(Term, Vars),
    encode_term(student, Term, Tokens, Encoded, []),
    assertion(Encoded == Vars),
    format_message(Tokens, Text),
    parse_message(Text, Parsed),
    decode_term(grader, Parsed, Safe),
    Safe = [_, _, Marker, _, _, _],
    assertion(Marker = '$dp_escaped_term'("$dp_handle", [_,_])),
    encode_term(goal, Safe, Back, _, []),
    assertion(Back == Tokens),
    decode_term(student, Back, Copy),
    assertion(Term =@= Original),
    assertion(Copy =@= Original).

test(unknown_names_stay_strings, [forall(trial(Seed))]) :-
    format(string(Name), "fresh_🌻_~d", [Seed]),
    Tokens = [["dict",1], ["atom",Name], ["atom",Name],
              ["compound",Name,1], ["atom",Name]],
    format_message(Tokens, Message),
    parse_message(Message, Parsed),
    decode_term(grader, Parsed, Term),
    encode_term(grader, Term, Back),
    assertion(Back == Tokens),
    assertion(\+ (current_atom(A), atom(A), atom_string(A, Text), Text == Name)).

test(wide_atoms_in_native_and_opaque_dicts) :-
    Term = '🌻'{'árvíz': 'tűz'},
    encode_term(student, Term, Tokens),
    decode_term(grader, Tokens, Copy),
    assertion(Copy == Term),
    Opaque = '$dp_unknown_dict'('$dp_unknown_atom'("fresh_tag_🌻"), ['árvíz'-'tűz']),
    encode_term(grader, Opaque, Wire),
    decode_term(grader, Wire, Restored),
    assertion(Restored == Opaque).

test(stream_is_still_opaque, [throws(error(swipl_term_transfer(blob), _))]) :-
    current_input(Stream),
    encode_term(student, [Stream], _).

test(handle_slots_belong_to_one_session, [forall(trial(Seed))]) :-
    start_handles(Seed),
    random_between(1, 16, Width),
    new_group(0, Width, Cell),
    Last is Width - 1,
    random_between(0, Last, Slot),
    make_handle(Cell, Slot, Handle),
    Goal = check(Handle, [pair(Handle, Handle)]),
    encode_term(goal, Goal, Tokens, [], [group(Cell, 0, Width)]),
    numlist(0, Last, Roots),
    decode_term(student, [Roots], Tokens, Copy, _),
    assertion(Copy == check(Slot, [pair(Slot, Slot)])),
    Next is Seed + 1,
    start_handles(Next),
    catch((encode_term(goal, Goal, _), fail), error(domain_error(student_handle, _), _), true).

test(decoder_consumes_exactly_one_term, [forall(trial(_Seed))]) :-
    answer(Term),
    encode_term(student, Term, Tokens),
    length(Tokens, Count),
    Last is Count - 1,
    random_between(0, Last, N),
    length(Prefix, N),
    append(Prefix, _, Tokens),
    append(Tokens, [["nil"]], Surplus),
    forall((member(Side, [student, grader]), member(Bad, [Prefix, Surplus])),
           catch((decode_term(Side, Bad, _), fail), error(swipl_term_protocol, _), true)).

test(pattern_captures_preserve_identity_and_constraints, [forall(trial(_Seed))]) :-
    payload(Payload),
    random_between(2, 1000, Max),
    X in 1..Max,
    Y in 1..Max,
    Pattern = result{key:[A,B|A], other:B},
    encode_term(grader, Pattern, Tokens, _, []),
    Term = result{key:[Payload,X|Payload], other:X},
    once(match_pattern(Tokens, Term, Captures)),
    get_assoc(0, Captures, First),
    get_assoc(1, Captures, Second),
    assertion(First == Payload),
    assertion(Second == X),
    assertion(\+ match_pattern(Tokens, result{key:[Payload,X|Payload], other:Y}, _)),
    assertion(\+ match_pattern(Tokens, result{key:[Payload,X|Payload], other:1}, _)),
    fd_dom(X, Domain),
    assertion(Domain == 1..Max).

test(by_value_rejects_cycles, [forall(trial(_Seed)), throws(error(swipl_term_transfer(cyclic), _))]) :-
    payload(Term),
    Cycle = node(Term, Cycle),
    encode_term(student, [Term, Cycle], _).

test(by_value_rejects_constraints,
     [forall(trial(_Seed)), throws(error(swipl_term_transfer(attributed_variable), _))]) :-
    payload(Term),
    random_between(2, 1000, Max),
    X in 1..Max,
    encode_term(student, [Term, X], _).

:- end_tests(transfer).
