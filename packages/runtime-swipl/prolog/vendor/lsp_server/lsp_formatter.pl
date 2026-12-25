% From lsp_server 3.18.2 by James Cash, https://github.com/jamesnvc/lsp_server,
% commit e69089fcf2dbc13ebf3695729abf14abcd7c4be5. BSD 2-Clause License: see LICENSE.
%
% Changed for dp-wasm: formats a string, reading it with a module's operators;
% puts spaces around operators; leaves comments after and block comments
% between clauses where they are; closes `(   a ; b )` with one space; makes no
% list of edits.

:- module(lsp_formatter, [ formatted/3 ]).

/** <module> LSP Formatter

Module for formatting Prolog source code

@author James Cash

*/

:- use_module(library(aggregate), [ aggregate_all/3 ]).
:- use_module(library(lists), [ member/2 ]).
:- use_module(lsp_formatter_parser, [ reified_format/3,
                                      emit_reified/2 ]).

%! formatted(+Text:string, +Module:atom, -Formatted:string) is det.
%
%  Formats Prolog source code, read with the operators of Module. Throws
%  its first syntax error.
formatted(Text, Module, Formatted) :-
    reified_format(Text, Module, Reified),
    apply_format_rules(Module, Reified, Rules),
    with_output_to(string(Formatted), emit_reified(current_output, Rules)).

%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%
% Formatting rules
%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%

apply_format_rules(Module, Content, Formatted) :-
    phrase(formatter_rules(Module), Content, Formatted).

formatter_rules(Module) -->
    collapse_whitespace,
    space_around_operators(Module),
    fact_only_one_space,
    commas_exactly_one_space,
    correct_indentation(_{state: [toplevel], column: 0, leading_spaces: [],
                          parens: []}).

collapse_whitespace([], []) :- !.
collapse_whitespace([white(A), white(B)|InRest], [white(AB)|OutRest]) :- !,
    AB is A + B,
    collapse_whitespace(InRest, OutRest).
collapse_whitespace([In|InRest], [In|OutRest]) :-
    collapse_whitespace(InRest, OutRest).

% Low-priority infix operators, such as `:-`, `->`, `is` and `=`, get a space
% on both sides. Others, such as in `N-1` and `lists:append`, stay as they are.
space_around_operators(Module, In, Out) :-
    space_around_operators(In, Module, start, Out).

space_around_operators([], _, _, Out) => Out = [].
space_around_operators([Op|InRest], Module, Previous, Out),
    ends_operand(Previous), spaced_operator(Module, Op) =>
    Out = [white(1)|Out1],
    space_after_operator([Op|InRest], Module, Out1).
space_around_operators([white(N), Op|InRest], Module, Previous, Out),
    ends_operand(Previous), spaced_operator(Module, Op) =>
    Out = [white(N)|Out1],
    space_after_operator([Op|InRest], Module, Out1).
space_around_operators([newline, Op|InRest], Module, Previous, Out),
    ends_operand(Previous), spaced_operator(Module, Op) =>
    Out = [newline|Out1],
    space_after_operator([Op|InRest], Module, Out1).
space_around_operators([In|InRest], Module, Previous0, Out) =>
    Out = [In|OutRest],
    ( memberchk(In, [white(_), newline, comment(_)])
    -> Previous = Previous0
    ;  Previous = In ),
    space_around_operators(InRest, Module, Previous, OutRest).

space_after_operator([Op, Next|InRest], Module, Out) :-
    ( memberchk(Next, [white(_), newline])
    -> Out = [Op|OutRest]
    ;  Out = [Op, white(1)|OutRest] ),
    space_around_operators([Next|InRest], Module, Op, OutRest).

% Otherwise what follows is a prefix operator.
ends_operand(simple(_)).
ends_operand(string(_)).
ends_operand(term_end(_, State)) :- State \== toplevel.
ends_operand(list_end).
ends_operand(braces_end).
ends_operand(parens_end).
ends_operand(dict_end).

spaced_operator(Module, term_begin(Func, _, false)) :-
    current_op(Priority, Type, Module:Func),
    memberchk(Type, [xfx, xfy, yfx]),
    Priority >= 700, !.

fact_only_one_space([], Out) => Out = [].
fact_only_one_space([term_end(F, toplevel), white(_), Next|InRest], Out),
    Next \= newline, Next \= comment(_) =>
    Out = [term_end(F, toplevel), white(1), Next|OutRest],
    fact_only_one_space(InRest, OutRest).
fact_only_one_space([Other|InRest], Out) =>
    Out = [Other|OutRest],
    fact_only_one_space(InRest, OutRest).

commas_exactly_one_space([], Out) => Out = [].
commas_exactly_one_space([white(_), comma|InRest], Out) =>
    commas_exactly_one_space([comma|InRest], Out).
commas_exactly_one_space([comma, white(_)|InRest], Out), InRest \= [comment(_)|_] =>
    Out = [comma, white(1)|OutRest],
    commas_exactly_one_space(InRest, OutRest).
commas_exactly_one_space([comma, Next|InRest], Out), Next \= white(_), Next \= newline =>
    Out = [comma, white(1), Next|OutRest],
    commas_exactly_one_space(InRest, OutRest).
commas_exactly_one_space([Other|Rest], Out) =>
    Out = [Other|OutRest],
    commas_exactly_one_space(Rest, OutRest).

correct_indentation(_, [], []) :- !.
correct_indentation(State0,
                    [term_begin(Func, Type, Parens)|InRest],
                    [term_begin(Func, Type, Parens)|OutRest]) :-
    indent_state_top(State0, toplevel),
    Func = ':-', !,
    indent_state_push(State0, declaration, State1),
    update_state_column(State1, term_begin(Func, Type, Parens), State2),
    push_state_open_spaces(State2, InRest, State3),
    correct_indentation(State3, InRest, OutRest).
correct_indentation(State0,
                    [term_begin(Func, Type, Parens)|InRest],
                    [term_begin(Func, Type, Parens)|OutRest]) :-
    indent_state_top(State0, toplevel), !,
    update_state_column(State0, term_begin(Func, Type, Parens), State1),
    indent_state_push(State1, defn_head(State1.column, false), State2),
    push_state_open_spaces(State2, InRest, State3),
    correct_indentation(State3, InRest, OutRest).
correct_indentation(State0, [In|InRest], [In|OutRest]) :-
    indent_state_top(State0, toplevel),
    In = simple(_), !,
    indent_state_push(State0, defn_head_neck, State1),
    update_state_column(State1, In, State2),
    correct_indentation(State2, InRest, OutRest).
correct_indentation(State0,
                    [term_begin(Neckish, T, P)|InRest],
                    [term_begin(Neckish, T, P)|OutRest]) :-
    memberchk(Neckish, [':-', '=>', '-->']),
    indent_state_top(State0, defn_head_neck), !,
    indent_state_pop(State0, State1),
    indent_state_push(State1, defn_body, State2),
    update_state_column(State2, term_begin(Neckish, T, P), State3),
    push_state_open_spaces(State3, InRest, State4),
    correct_indentation(State4, InRest, OutRest).
correct_indentation(State0, [In|InRest], Out) :-
    once((In = term_begin('->', compound, false)
         ; In = term_begin('*->', compound, false)
         ; In = term_begin(';', compound, false))),
    indent_state_top(State0, defn_body_indent), !,
    indent_state_pop(State0, State1),
    once(( paren_state_top(State1, Indent) ; Indent = 0 )),
    Out = [white(Indent)|OutRest],
    update_state_column(State1, white(Indent), State4),
    correct_indentation(State4, [In|InRest], OutRest).
correct_indentation(State0, [newline|InRest], [newline|Out]) :- !,
    ( indent_state_top(State0, defn_body_indent)
    -> State1 = State0
    ; indent_state_push(State0, defn_body_indent, State1) ),
    update_state_column(State1, newline, State2),
    correct_indentation(State2, InRest, Out).
correct_indentation(State0, [White, Comment|InRest], [White, Comment|OutRest]) :-
    % block comments between clauses, such as section headings, stay in place
    White = white(_),
    Comment = comment(Text),
    sub_string(Text, 0, _, _, "/*"),
    indent_state_top(State0, defn_body_indent),
    indent_state_pop(State0, State1),
    indent_state_top(State1, toplevel), !,
    correct_indentation(State1, InRest, OutRest).
correct_indentation(State0, [In|InRest], Out) :-
    indent_state_top(State0, defn_body_indent), !,
    ( In = white(_)
    -> correct_indentation(State0, InRest, Out)
    ;  insert_whitespace_to_indent(State0, [In|InRest], Out) ).
correct_indentation(State0, [In|InRest], [In|OutRest]) :-
    In = term_begin(';', compound, false), !,
    update_alignment(State0, State1),
    update_state_column(State1, In, State2),
    %% indent_state_top(State2, StateTop),
    copy_current_alignment(State2, CurrentAlign),
    indent_state_push(State2, CurrentAlign, State3),
    push_state_open_spaces(State3, InRest, State4),
    correct_indentation(State4, InRest, OutRest).
correct_indentation(State0, [In|InRest], [In|OutRest]) :-
    functor(In, Name, _Arity, _Type),
    atom_concat(_, '_begin', Name), !,
    % if we've just begun something...
    update_alignment(State0, State1),
    update_state_column(State1, In, State2),
    indent_state_push(State2, begin(State2.column, State1.column), State3),
    push_state_open_spaces(State3, InRest, State4),
    ( Name == parens_begin
    -> paren_state_push(State4, State1.column, State5)
    ;  State5 = State4 ),
    correct_indentation(State5, InRest, OutRest).
correct_indentation(State0, [In|InRest], [In|OutRest]) :-
    indent_state_top(State0, defn_head(_, _)),
    In = term_end(_, S), S \= toplevel, !,
    indent_state_pop(State0, State1),
    indent_state_push(State1, defn_head_neck, State2),
    update_state_column(State2, In, State3),
    pop_state_open_spaces(State3, _, State4),
    correct_indentation(State4, InRest, OutRest).
correct_indentation(State0, [In|InRest], Out) :-
    ending_term(In), !,
    indent_state_pop(State0, State1),
    update_state_column(State1, In, State2),
    pop_state_open_spaces(State2, Spaces, State3),
    ( In \= term_end(false, _), In \= term_end(_, toplevel), Spaces > 0
    -> Out = [white(1), In|OutRest]
    ;  Out = [In|OutRest] ),
    ( In == parens_end
    -> paren_state_pop(State3, State4)
    ;  State3 = State4 ),
    correct_indentation(State4, InRest, OutRest).
correct_indentation(State0, [In, NextIn|InRest], Out) :-
    In = white(_),
    ending_term(NextIn), !,
    correct_indentation(State0, [NextIn|InRest], Out).
correct_indentation(State0, [In|InRest], [In|OutRest]) :-
    memberchk(In, [white(_), newline]), !,
    update_state_column(State0, In, State1),
    correct_indentation(State1, InRest, OutRest).
correct_indentation(State0, [In|InRest], [In|OutRest]) :- !,
    ( In \= white(_)
    -> update_alignment(State0, State1)
    ; State1 = State0 ),
    update_state_column(State1, In, State2),
    correct_indentation(State2, InRest, OutRest).

copy_current_alignment(State, Alignment), indent_state_top(State, defn_body) =>
    Alignment = align(4, 4).
copy_current_alignment(State, Alignment), indent_state_top(State, align(_, _)) =>
    indent_state_top(State, Alignment).
copy_current_alignment(State, Alignment), indent_state_top(State, begin(Col, BeganAt)) =>
    Alignment = begin(Col, BeganAt).
copy_current_alignment(State, Alignment), indent_state_top(State, defn_body_indent) =>
    Alignment = align(4, 4).
copy_current_alignment(State, Alignment), indent_state_top(State, defn_head(Column, _Aligned)) =>
    Alignment = align(Column, Column).
copy_current_alignment(State, Alignment), indent_state_top(State, defn_head_neck) =>
    Alignment = align(4, 4).
copy_current_alignment(State, Alignment), indent_state_top(State, declaration) =>
    Alignment = align(2, 2).
copy_current_alignment(State, Alignment) =>
    indent_state_top(State, Alignment).

insert_whitespace_to_indent(State0, [In|InRest], Out) :-
    indent_state_pop(State0, State1),
    ( indent_state_top(State1, begin(_, BeganAt))
      % state top = begin means prev line ended with an open paren
    -> % so pop that off and align as if one step "back"
       indent_state_pop(State1, StateX),
       whitespace_indentation_for_state(StateX, PrevIndent),
       IncPrevIndent is PrevIndent + 4,
       indent_state_push(StateX, align(IncPrevIndent, BeganAt), State2)
    ; State2 = State1 ),
    update_alignment(State2, State3),
    ( ending_term(In)
    -> indent_for_end_term(State3, In, State4, Indent)
    ; whitespace_indentation_for_state(State3, Indent),
      State4 = State3 ),
    Out = [white(Indent)|OutRest],
    update_state_column(State4, white(Indent), State5),
    correct_indentation(State5, [In|InRest], OutRest).

indent_for_end_term(State0, In, State, Indent) :-
    % for a paren ending a term, align a level up
    In = term_end(true, _), !,
    indent_state_pop(State0, State_),
    pop_state_open_spaces(State0, _, State1),
    push_state_open_spaces(State1, 0, State),
    whitespace_indentation_for_state(State_, Indent).
indent_for_end_term(State0, In, State, Indent) :-
    % for a brace ending a dict, align two levels up level up
    In = dict_end, !,
    indent_state_pop(State0, State_),
    indent_state_pop(State_, State__),
    pop_state_open_spaces(State0, _, State1),
    push_state_open_spaces(State1, 0, State),
    whitespace_indentation_for_state(State__, Indent).
indent_for_end_term(State0, _In, State, Indent) :-
    % for another ending term, align to the open
    % if we have alignment infomation.
    indent_state_top(State0, Top),
    Top = align(_, Indent), !,
    pop_state_open_spaces(State0, _, State1),
    push_state_open_spaces(State1, 0, State).
indent_for_end_term(State0, _In, State, Indent) :-
    % otherwise, at top-level, just pop state.
    indent_state_pop(State0, State_),
    pop_state_open_spaces(State0, _, State1),
    push_state_open_spaces(State1, 0, State),
    whitespace_indentation_for_state(State_, Indent).

ending_term(Term) :-
    functor(Term, Name, _, _),
    atom_concat(_, '_end', Name).

outdent_align(State, Outdented) :-
    whitespace_indentation_for_state(State, Indent),
    Outdented is Indent - 2.

update_alignment(State0, State2) :-
    indent_state_top(State0, begin(Col, BeganAt)), !,
    indent_state_pop(State0, State1),
    AlignCol is max(Col, State1.column),
    indent_state_push(State1, align(AlignCol, BeganAt), State2).
update_alignment(State0, State2) :-
    indent_state_top(State0, defn_head(Col, false)), !,
    indent_state_pop(State0, State1),
    AlignCol is max(Col, State1.column),
    indent_state_push(State1, defn_head(AlignCol, true), State2).
update_alignment(State, State).

whitespace_indentation_for_state(State, Indent) :-
    indent_state_top(State, align(Indent, _)), !.
whitespace_indentation_for_state(State, Indent) :-
    indent_state_top(State, defn_head(Indent, _)), !.
whitespace_indentation_for_state(State, Indent) :-
    get_dict(state, State, Stack),
    aggregate_all(count,
                  ( member(X, Stack),
                    memberchk(X, [parens_begin, braces_begin, term_begin(_, _, _)]) ),
                  ParensCount),
    ( indent_state_contains(State, defn_body)
    -> MoreIndent = 4
    ;  MoreIndent = 0 ),
    Indent is ParensCount * 2 + MoreIndent.

indent_state_top(State, Top) :-
    _{state: [Top|_]} :< State.

indent_state_contains(State, Needle) :-
    _{state: Stack} :< State,
    memberchk(Needle, Stack).

paren_state_push(State0, NewTop, State1) :-
    _{parens: OldParens} :< State0,
    put_dict(parens, State0, [NewTop|OldParens], State1).

paren_state_pop(State0, State1) :-
    _{parens: [_|Parens]} :< State0,
    put_dict(parens, State0, Parens, State1).

paren_state_top(State0, Top) :-
    _{parens: [Top|_]} :< State0.

indent_state_push(State0, NewTop, State1) :-
    _{state: Stack} :< State0,
    put_dict(state, State0, [NewTop|Stack], State1).

indent_state_pop(State0, State1) :-
    _{state: [_|Rest]} :< State0,
    put_dict(state, State0, Rest, State1).

update_state_column(State0, newline, State1) :- !,
    put_dict(column, State0, 0, State1).
update_state_column(State0, Term, State1) :-
    emit_reified(string(S), [Term]),
    string_length(S, Len),
    NewCol is State0.column + Len,
    put_dict(column, State0, NewCol, State1).

push_state_open_spaces(State0, Next, State1) :-
    _{leading_spaces: PrevSpaces} :< State0,
    ( Next = [white(N)|_]
    -> put_dict(leading_spaces, State0, [N|PrevSpaces], State1)
    ; put_dict(leading_spaces, State0, [0|PrevSpaces], State1) ).

pop_state_open_spaces(State0, Top, State1) :-
    _{leading_spaces: [Top|Spaces]} :< State0,
    put_dict(leading_spaces, State0, Spaces, State1).
