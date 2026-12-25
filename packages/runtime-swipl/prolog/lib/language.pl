:- module(dp_swipl_language, [answer/2]).

/** <module> Language intelligence for the editor

Answers the editor's requests about a source from SWI-Prolog's
cross-referencer, which reads the clauses that parse and runs none of the
source's directives. So the source needn't compile, and the VM can stay for
the next request.

What it tells of predicates of the system and the libraries is from the
manual, module `dp_swipl_manual`, which the host loads first, if it was built.

Lines count from 1; columns from 0, in UTF-16 code units, as the editor
counts them.
*/

:- use_module(bridge_io, [parse_message/2]).
:- use_module(library(apply), [exclude/3, foldl/4, maplist/3]).
:- use_module(library(json), [json_write_dict/3]).
:- use_module(library(lists), [append/3, last/2, member/2, nth1/3, reverse/2, same_length/2]).
:- use_module(library(operators), [pop_operators/1, push_operators/2]).
:- use_module(library(prolog_xref),
              [xref_called/5, xref_clean/1, xref_defined/3, xref_op/2, xref_source/2]).
:- use_module(lsp_formatter, [formatted/3]).
:- use_module(lsp_reading_source, [read_term_positions/3]).

:- dynamic analysed/2, offered/3.
:- thread_local collecting/0, problem/2.
:- multifile user:message_hook/3.

submission_path('/submission/source.pl').
max_completions(200).

%!  answer(+Input, -Output) is det.
%
%   Input is a JSON array of the operation and its arguments; Output an
%   object as `LanguageReply` in `packages/core/src/language.ts`.
answer(Input, Output) :-
    parse_message(Input, Request),
    (   catch(request(Request, Value), Error, true)
    ->  (   var(Error)
        ->  Reply = _{ok: true, value: Value}
        ;   message_to_string(Error, Text),
            Reply = _{ok: false, error: Text}
        )
    ;   Reply = _{ok: false, error: "The request failed."}
    ),
    with_output_to(string(Output),
                   json_write_dict(current_output, Reply, [width(0)])).

request(["complete", Source, Line, Column], Completions) :-
    complete(Source, Line, Column, Completions).
request(["hover", Source, Line, Column], Hover) :-
    ( hover(Source, Line, Column, Hover0) -> Hover = Hover0 ; Hover = null ).
request(["format", Source], Formatted) :-
    format_source(Source, Formatted).
request(["check", Source], Diagnostics) :-
    check(Source, Diagnostics).


                /*******************************
                *           ANALYSIS           *
                *******************************/

%!  analyse(+Source, -File, -Problems) is det.
%
%   Cross-references Source, unless it was the last. Problems are the
%   messages meanwhile, as Line-Message.
analyse(Source, File, Problems) :-
    submission_path(File),
    (   analysed(Source, Problems)
    ->  true
    ;   retractall(analysed(_, _)),
        ignore(xref_clean(File)),
        setup_call_cleanup(
            open(File, write, Out, [encoding(utf8)]),
            write(Out, Source),
            close(Out)),
        setup_call_cleanup(
            assertz(collecting, Ref),
            ( catch(xref_source(File, [silent(false)]), Error, note_problem(Error)),
              findall(Line-Message, problem(Line, Message), Problems)
            ),
            ( erase(Ref), retractall(problem(_, _)) )),
        assertz(analysed(Source, Problems))
    ).

user:message_hook(Message, Kind, _) :-
    dp_swipl_language:collecting,
    memberchk(Kind, [error, warning]),
    dp_swipl_language:note_problem(Message).

note_problem(Message) :-
    ( source_location(_, Line) -> true ; Line = 1 ),
    assertz(problem(Line, Message)).

%!  local_predicate(+File, ?Name, ?Arity, -Line) is nondet.
%
%   The source defines or declares the predicate, first at Line.
local_predicate(File, Name, Arity, Line) :-
    ( nonvar(Name), nonvar(Arity) -> functor(Head, Name, Arity) ; true ),
    xref_defined(File, Head, How),
    callable(Head),
    definition_line(How, Line),
    functor(Head, Name, Arity).

definition_line(How, Line) :-
    compound(How),
    \+ How = imported(_),
    arg(1, How, Line),
    integer(Line).

imported_predicate(File, Name, Arity) :-
    xref_defined(File, Head, imported(_)),
    callable(Head),
    functor(Head, Name, Arity).


                /*******************************
                *          COMPLETION          *
                *******************************/

%   Variables are the editor's: it offers the words of the text, too.
complete(Source, LineNumber, Column, Completions) :-
    split_string(Source, "\n", "", Lines),
    line(Lines, LineNumber, Line),
    character_column(Line, Column, Index),
    word_before(Line, Index, Prefix),
    (   variable_start(Prefix)
    ->  Completions = []
    ;   analyse(Source, File, _),
        findall(Name/Arity, ( local_predicate(File, Name, Arity, _),
                              offers(Prefix, Name) ), Local),
        findall(Name/Arity, ( imported_predicate(File, Name, Arity),
                              offers(Prefix, Name) ), Imported),
        findall(Name/Arity, ( offered(Name, Arity),
                              offers(Prefix, Name) ), Offered),
        sort(Local, Local1),
        append(Imported, Offered, Other),
        sort(Other, Other1),
        exclude(among(Local1), Other1, Other2),
        append(Local1, Other2, All),
        max_completions(Max),
        first(Max, All, Kept),
        maplist(completion(File, Lines), Kept, Completions)
    ).

offers(Prefix, Name) :-
    sub_atom(Name, 0, _, _, Prefix),
    sub_atom(Name, 0, 1, _, Char),
    char_type(Char, csymf).

among(List, Element) :- memberchk(Element, List).

completion(File, Lines, Name/Arity, Completion) :-
    describe(File, Lines, Name, Arity, Signature, _, Doc),
    atom_string(Name, Label),
    Completion = _{label: Label, kind: "function", detail: Signature, doc: Doc}.

%!  offered(?Name, ?Arity) is nondet.
%
%   Predicates of the engine and of libraries that load by themselves: with
%   the manual, the documented ones, as the rest are internal or obsolete, and
%   arithmetic functions.
offered(Name, Arity) :-
    (   offered(_, _, _)
    ->  true
    ;   forall(( has_manual
               ->  dp_swipl_manual:documented(Name0, Arity0, Section, _, _),
                   provided(Section, Name0, Arity0, Library)
               ;   undocumented(Name0, Arity0, Library)
               ),
               assertz(offered(Name0, Arity0, Library)))
    ),
    offered(Name, Arity, _).

has_manual :- current_predicate(dp_swipl_manual:documented/5).

%!  documented(+Name, +Arity, +Origin, -Signature, -Doc) is semidet.
%
%   Libraries can have different predicates of the same name, so a library's is
%   described by the manual's section on that library, or by one that names no
%   library, but never by that on another.
documented(Name, Arity, Origin, Signature, Doc) :-
    has_manual,
    (   dp_swipl_manual:documented(Name, Arity, Section, Signature, Doc),
        section_on(Section, Origin)
    ->  true
    ;   dp_swipl_manual:documented(Name, Arity, none, Signature, Doc)
    ->  true
    ;   Origin == system,
        functor(Head, Name, Arity),
        predicate_property(system:Head, defined),
        dp_swipl_manual:documented(Name, Arity, Section, Signature, Doc),
        Section \== function
    ->  true
    ).

section_on(function, function).
section_on(Section, library(Path)) :-
    atom_concat(/, Section, End),
    atom_concat(/, Path, Whole),
    sub_atom(Whole, _, _, 0, End).

%!  origin(+File, +Name, +Arity, -Origin) is det.
%
%   Where a predicate that isn't the source's own is from: `system`, or
%   `library(Path)`, without the extension.
origin(File, Name, Arity, library(Path)) :-
    functor(Head, Name, Arity),
    xref_defined(File, Head, imported(From)),
    !,
    ( From = library(Path0) -> true ; Path0 = From ),
    format(atom(Path1), "~w", [Path0]),
    file_name_extension(Path, _, Path1).
origin(_, Name, Arity, library(Path)) :-
    '$in_library'(Name, Arity, Path),
    !.
origin(_, _, _, system).

undocumented(Name, Arity, system) :-
    predicate_property(system:Head, visible),
    functor(Head, Name, Arity),
    \+ sub_atom(Name, 0, _, _, $).
undocumented(Name, Arity, Library) :-
    '$in_library'(Name, Arity, Library).

provided(function, _, _, function) :-
    !.
provided(_, Name, Arity, system) :-
    functor(Head, Name, Arity),
    predicate_property(system:Head, defined),
    !.
provided(_, Name, Arity, Library) :-
    '$in_library'(Name, Arity, Library),
    !.

%!  describe(+File, +Lines, +Name, +Arity, -Signature, -Library, -Doc) is det.
%
%   Library is `none` for the source's own, the system's and functions.
describe(File, Lines, Name, Arity, Signature, none, Doc) :-
    local_predicate(File, Name, Arity, Line),
    !,
    leading_comment(Lines, Line, Comment),
    (   Comment = [Heading|Rest],
        comment_signature(Name, Heading, Signature, Text)
    ->  doc_text([Text|Rest], Doc)
    ;   indicator(Name, Arity, Signature),
        doc_text(Comment, Doc)
    ).
describe(File, _, Name, Arity, Signature, Library, Doc) :-
    origin(File, Name, Arity, Origin),
    documented(Name, Arity, Origin, Signature, Doc),
    !,
    origin_library(Origin, Library).
describe(_, _, Name, Arity, Signature, none, Doc) :-
    documented(Name, Arity, function, Signature, Doc),
    !.
describe(File, _, Name, Arity, Signature, Library, "") :-
    origin(File, Name, Arity, Origin),
    origin_library(Origin, Library),
    indicator(Name, Arity, Signature).

indicator(Name, Arity, Text) :-
    format(string(Text), "~q", [Name/Arity]).

origin_library(system, none).
origin_library(library(Path), Library) :-
    file_base_name(Path, Base),
    format(string(Library), "library(~w)", [Base]).


                /*******************************
                *           COMMENTS           *
                *******************************/

%!  leading_comment(+Lines, +Line, -Comment) is det.
%
%   The lines of the comment right above Line, without their markers.
leading_comment(Lines, Line, Comment) :-
    Before is Line - 1,
    first(Before, Lines, Above),
    reverse(Above, Upwards),
    (   Upwards = [Last|_],
        string_concat(_, "*/", Last)
    ->  block_comment(Upwards, [], Comment0)
    ;   line_comment(Upwards, [], Comment0)
    ),
    exclude(==(""), Comment0, NonEmpty),
    ( NonEmpty == [] -> Comment = [] ; Comment = Comment0 ).

line_comment([Line|Upwards], Below, Comment) :-
    string_concat("%", Rest, Line),
    !,
    split_string(Rest, "", "%! \t\r", [Text]),
    line_comment(Upwards, [Text|Below], Comment).
line_comment(_, Comment, Comment).

block_comment([Line|Upwards], Below, Comment) :-
    split_string(Line, "", "/*! \t\r", [Text]),
    (   sub_string(Line, _, _, _, "/*")
    ->  Comment = [Text|Below]
    ;   block_comment(Upwards, [Text|Below], Comment)
    ).
block_comment([], _, []).

%   The first line shows the call, as `fib(+N, -F) is det.`, with nothing
%   else, or `fib(N, F): F is the Nth number.`
comment_signature(Name, Line, Signature, Text) :-
    format(string(Start), "~w(", [Name]),
    string_concat(Start, _, Line),
    sub_string(Line, Before, 1, After, ")"),
    End is Before + 1,
    sub_string(Line, 0, End, _, Call),
    balanced(Call),
    !,
    sub_string(Line, End, After, 0, Rest),
    (   string_concat(" is ", _, Rest)
    ->  split_string(Line, "", ". ", [Signature]),
        Text = ""
    ;   Signature = Call,
        split_string(Rest, "", ".:- ", [Stripped]),
        ( Stripped == "" -> Text = "" ; split_string(Rest, "", ":- ", [Text]) )
    ).

balanced(Text) :-
    findall(B, sub_string(Text, B, _, _, "("), Open),
    findall(B, sub_string(Text, B, _, _, ")"), Close),
    same_length(Open, Close).

doc_text(Lines, Doc) :-
    atomic_list_concat(Lines, '\n', Atom),
    split_string(Atom, "", " \n", [Doc]).


                /*******************************
                *             HOVER            *
                *******************************/

hover(Source, LineNumber, Column, Hover) :-
    split_string(Source, "\n", "", Lines),
    line(Lines, LineNumber, Line),
    character_column(Line, Column, Index),
    token_at(Line, Index, From, To, Token),
    \+ variable_start(Token),
    atom_string(Name, Token),
    analyse(Source, File, _),
    findall(Arity, known(File, Name, Arity), Arities0),
    sort(Arities0, Arities),
    Arities \== [],
    maplist(hover_item(File, Lines, Name), Arities, Items),
    position(LineNumber, Line, From, FromPosition),
    position(LineNumber, Line, To, ToPosition),
    Hover = _{from: FromPosition, to: ToPosition, items: Items}.

known(File, Name, Arity) :- local_predicate(File, Name, Arity, _).
known(File, Name, Arity) :- imported_predicate(File, Name, Arity).
known(_, Name, Arity) :- offered(Name, Arity).

hover_item(File, Lines, Name, Arity, Item) :-
    describe(File, Lines, Name, Arity, Signature, Library, Doc),
    ( Library == none -> Specs = [] ; Specs = [Library] ),
    Item = _{title: Signature, kind: "predicate", specs: Specs, doc: Doc}.


                /*******************************
                *          DIAGNOSTICS         *
                *******************************/

check(Source, Diagnostics) :-
    split_string(Source, "\n", "", Lines),
    analyse(Source, File, Problems),
    findall(Diagnostic,
            ( member(Line-Message, Problems),
              problem_diagnostic(Message, Line, Source, Lines, Diagnostic)
            ),
            Reported),
    findall(Diagnostic, undefined(File, Problems, Lines, Diagnostic), Undefined),
    append(Reported, Undefined, Diagnostics).

problem_diagnostic(error(syntax_error(What), file(_, _, _, Offset)), _, Source, _,
                   Diagnostic) :-
    !,
    offset_position(Source, Offset, Position),
    message_to_string(error(syntax_error(What), _), Text),
    Diagnostic = _{severity: "error", message: Text, from: Position, to: null}.
problem_diagnostic(singletons(_, Names), Line, _, Lines, Diagnostic) :-
    !,
    member(Name, Names),
    locate(Lines, Line, Name, From, To),
    format(string(Text), "Singleton variable: ~w", [Name]),
    Diagnostic = _{severity: "warning", message: Text, from: From, to: To}.
problem_diagnostic(Message, Line, _, _, Diagnostic) :-
    message_to_string(Message, Text),
    Diagnostic = _{severity: "warning", message: Text,
                   from: _{line: Line, column: 0}, to: null}.

undefined(File, Problems, Lines, Diagnostic) :-
    findall(Line-(Name/Arity),
            ( xref_called(File, Goal, _, _, Line),
              integer(Line),
              callable(Goal),
              \+ Goal = _:_,
              functor(Goal, Name, Arity),
              \+ callable_here(File, Goal, Name, Arity),
              \+ broken(Problems, Lines, Name)
            ),
            Calls0),
    sort(Calls0, Calls),
    member(Line-(Name/Arity), Calls),
    locate(Lines, Line, Name, From, To),
    format(string(Text), "Undefined predicate: ~q", [Name/Arity]),
    Diagnostic = _{severity: "warning", message: Text, from: From, to: To}.

callable_here(File, Goal, _, _) :- xref_defined(File, Goal, _), !.
callable_here(_, Goal, _, _) :- predicate_property(system:Goal, defined), !.
callable_here(_, _, Name, Arity) :- '$in_library'(Name, Arity, _), !.

%   A clause that doesn't parse may define the predicate.
broken(Problems, Lines, Name) :-
    memberchk(_-error(syntax_error(_), _), Problems),
    atom_length(Name, Length),
    member(Line, Lines),
    sub_string(Line, 0, Length, _, Start),
    atom_string(Name, Start),
    token_at(Line, 0, 0, Length, _),
    !.


                /*******************************
                *          FORMATTING          *
                *******************************/

%!  format_source(+Source, -Formatted) is det.
%
%   Throws if Source has a syntax error: it can't be formatted, as in Elixir.
%   Formatting moves only white space. As a mistake there would change the
%   student's program, the result must have the same clauses and comments.
format_source(Source, Formatted) :-
    analyse(Source, File, _),
    findall(Op, xref_op(File, Op), Ops),
    Module = dp_swipl_format,
    setup_call_cleanup(
        push_operators(Module:Ops, Undo),
        ( formatted(Source, Module, Text),
          contents(Source, Module, Before),
          contents(Text, Module, After)
        ),
        pop_operators(Undo)),
    (   Before =@= After
    ->  Formatted = Text
    ;   throw(error(system_error("formatting would change the program"), _))
    ).

contents(Text, Module, Contents) :-
    read_term_positions(Text, Module, Terms),
    maplist(term_contents, Terms, Contents).

%   Lines of comments can move apart, or a block comment's with the first.
term_contents(Read, Read.term-Lines) :-
    findall(Line,
            ( member(_-Comment, Read.comments),
              split_string(Comment, "\n", " \t\r", Lines0),
              member(Line, Lines0)
            ),
            Lines).


                /*******************************
                *           POSITIONS          *
                *******************************/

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

first(Count, List, First) :-
    (   length(First, Count),
        append(First, _, List)
    ->  true
    ;   First = List
    ).
