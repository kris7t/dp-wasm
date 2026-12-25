:- module(dp_swipl_diagnostics,
          [ problem_diagnostic/6, locate/5, line/3, token_at/5, word_before/3,
            variable_start/1, character_column/3, position/4 ]).

/** <module> Messages about a source, and positions in it

For both the compiler and the editor's cross-referencer, so that what both
find looks the same.

Lines count from 1; columns from 0, in UTF-16 code units, as the editor
counts them.
*/

:- use_module(library(apply), [foldl/4]).
:- use_module(library(lists), [last/2, member/2, nth1/3]).

%!  problem_diagnostic(+Severity, +Message, +Line, +Source, +Lines, -Diagnostic) is nondet.
%
%   Diagnostic is what the message term Message, printed at Line, says of the
%   source, whose lines are Lines. Line is `none` for a message that isn't
%   about a line of it.
problem_diagnostic(_, error(syntax_error(What), file(_, _, _, Offset)), Line, Source, _,
                   Diagnostic) :-
    Line \== none,
    !,
    offset_position(Source, Offset, Position),
    message_to_string(error(syntax_error(What), _), Text),
    Diagnostic = _{severity: "error", message: Text, from: Position, to: null}.
problem_diagnostic(_, singletons(_, Names), Line, _, Lines, Diagnostic) :-
    Line \== none,
    !,
    member(Name, Names),
    locate(Lines, Line, Name, From, To),
    format(string(Text), "Singleton variable: ~w", [Name]),
    Diagnostic = _{severity: "warning", message: Text, from: From, to: To}.
problem_diagnostic(Severity0, Message, Line, _, _, Diagnostic) :-
    message_to_string(Message, Text),
    atom_string(Severity0, Severity),
    ( Line == none -> From = null ; From = _{line: Line, column: 0} ),
    Diagnostic = _{severity: Severity, message: Text, from: From, to: null}.

%!  locate(+Lines, +Line, +Name, -From, -To) is det.
%
%   The first token Name from Line on, or else that line.
locate(Lines, Line, Name, From, To) :-
    (   atom_length(Name, Length),
        Length > 0,
        nth1(Number, Lines, Text),
        Number >= Line,
        sub_string(Text, Start, Length, _, Found),
        atom_string(Name, Found),
        End is Start + Length,
        token_at(Text, Start, Start, End, _)
    ->  position(Number, Text, Start, From),
        position(Number, Text, End, To)
    ;   From = _{line: Line, column: 0},
        To = null
    ).

line(Lines, Number, Line) :-
    ( nth1(Number, Lines, Line0) -> Line = Line0 ; Line = "" ).

%!  token_at(+Line, +Index, -From, -To, -Token) is semidet.
%
%   The word or the symbol-character atom the character at Index is in.
token_at(Line, Index, From, To, Token) :-
    string_codes(Line, Codes),
    nth0_code(Index, Codes, Code),
    member(Class, [word, symbol]),
    in_class(Class, Code),
    !,
    same_class_before(Class, Codes, Index, From0),
    same_class_after(Class, Codes, Index, To0),
    From = From0,
    To = To0,
    Length is To - From,
    sub_string(Line, From, Length, _, Token).

nth0_code(Index, Codes, Code) :-
    Number is Index + 1,
    nth1(Number, Codes, Code),
    !.

in_class(word, Code) :- code_type(Code, prolog_identifier_continue).
in_class(symbol, Code) :- code_type(Code, prolog_symbol).

same_class_before(Class, Codes, Index, From) :-
    (   Index > 0,
        Previous is Index - 1,
        nth0_code(Previous, Codes, Code),
        in_class(Class, Code)
    ->  same_class_before(Class, Codes, Previous, From)
    ;   From = Index
    ).

same_class_after(Class, Codes, Index, To) :-
    (   nth0_code(Index, Codes, Code),
        in_class(Class, Code)
    ->  Next is Index + 1,
        same_class_after(Class, Codes, Next, To)
    ;   To = Index
    ).

word_before(Line, Index, Word) :-
    string_codes(Line, Codes),
    same_class_before(word, Codes, Index, From),
    Length is Index - From,
    sub_string(Line, From, Length, _, Word).

variable_start(Token) :-
    sub_string(Token, 0, 1, _, First),
    char_type(First, prolog_var_start).

%!  character_column(+Line, +Column, -Index) is det.
%
%   Characters outside the BMP are two UTF-16 code units.
character_column(Line, Column, Index) :-
    string_codes(Line, Codes),
    character_column(Codes, Column, 0, Index).

character_column([Code|Codes], Column, Index0, Index) :-
    units(Code, Units),
    Column >= Units,
    !,
    Column1 is Column - Units,
    Index1 is Index0 + 1,
    character_column(Codes, Column1, Index1, Index).
character_column(_, _, Index, Index).

units(Code, Units) :- ( Code > 0xffff -> Units = 2 ; Units = 1 ).

position(Number, Line, Index, _{line: Number, column: Column}) :-
    sub_string(Line, 0, Index, _, Before),
    string_codes(Before, Codes),
    foldl(add_units, Codes, 0, Column).

add_units(Code, Column0, Column) :-
    units(Code, Units),
    Column is Column0 + Units.

offset_position(Source, Offset, Position) :-
    string_length(Source, Length),
    Offset1 is min(Offset, Length),
    sub_string(Source, 0, Offset1, _, Before),
    split_string(Before, "\n", "", Lines),
    length(Lines, Number),
    last(Lines, Line),
    string_length(Line, Index),
    position(Number, Line, Index, Position).
