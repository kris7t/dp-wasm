% From lsp_server 3.18.2 by James Cash, https://github.com/jamesnvc/lsp_server,
% commit e69089fcf2dbc13ebf3695729abf14abcd7c4be5. BSD 2-Clause License: see LICENSE.
%
% Changed for dp-wasm: only what the formatter needs, for a string; throws syntax
% errors instead of leaving out the clauses that have them; finds lines by
% binary search in a compound term.

:- module(lsp_reading_source, [ lines_start_end/2,
                                read_term_positions/3,
                                offset_line_position/4
                              ]).
/** <module> LSP Reading Source

Module for reading in Prolog source code with positions.

@author James Cash
*/

:- use_module(library(apply), [ maplist/2 ]).

%! lines_start_end(+Text:string, -LineStarts:compound) is det.
%
%  The offsets lines start at.
lines_start_end(Text, LineStarts) :-
    split_string(Text, "\n", "", Lines),
    line_starts(Lines, 0, Starts),
    compound_name_arguments(LineStarts, lines, Starts).

line_starts([], _, []).
line_starts([Line|Lines], Start, [Start|Starts]) :-
    string_length(Line, Length),
    Next is Start + Length + 1,
    line_starts(Lines, Next, Starts).

%! offset_line_position(+LineStarts:compound, +Offset:integer, -Line:integer, -Column:integer) is det.
offset_line_position(LineStarts, Offset, Line, Column) :-
    compound_name_arity(LineStarts, _, Count),
    last_line_before(1, Count, LineStarts, Offset, Line),
    arg(Line, LineStarts, Start),
    Column is Offset - Start.

last_line_before(Line, Line, _, _, Line) :- !.
last_line_before(Low, High, LineStarts, Offset, Line) :-
    Middle is (Low + High + 1) // 2,
    arg(Middle, LineStarts, Start),
    (   Start =< Offset
    ->  last_line_before(Middle, High, LineStarts, Offset, Line)
    ;   Before is Middle - 1,
        last_line_before(Low, Before, LineStarts, Offset, Line)
    ).

%! read_term_positions(+Text:string, +Module:atom, -TermsWithPositions:list) is det.
%
%  Read in all the terms of the source code, with the operators of Module, to
%  a list of dictionaries. Each dictionary has the following keys:
%    * term
%      The term read in, with variables replaced with the term '$var'(VariableName).
%    * subterm
%      The position of the subterms in term.
%    * comments
%      Comments before and in the term.
read_term_positions(Text, Module, TermsWithPositions) :-
    setup_call_cleanup(
        open_string(Text, Stream),
        read_terms(Stream, Module, TermsWithPositions),
        close(Stream)).

read_terms(Stream, Module, [Read|Rest]) :-
    read_term(Stream, Term, [module(Module),
                             subterm_positions(SubTermPos),
                             variable_names(VarNames),
                             comments(Comments),
                             syntax_errors(error)]),
    maplist(name_variable, VarNames),
    Read = _{term: Term, subterm: SubTermPos, comments: Comments},
    (   Term == end_of_file
    ->  Rest = []
    ;   read_terms(Stream, Module, Rest)
    ).

name_variable(Name='$var'(Name)).
