:- module(dp_swipl_grader_qlf,
          [ runtime_declaration/4, runtime_helpers/4, save_grader_qlf/2, save_include_qlf/2 ]).

:- use_module(library(apply), [maplist/2]).
:- use_module(library(lists), [member/2, memberchk/2, append/3, append/2, list_to_set/2]).

:- multifile prolog:error_message//1.

% The prepared cases and the ordinary predicates of the script are runtime
% code. Compilation hooks and the declarations that generated the cases
% belong to the build. Table wrappers are recreated by their declarations.
runtime_predicate(Name/Arity) :-
    \+ memberchk(Name/Arity,
                  [ build_tests/0, '$dp_test_declaration'/4,
                    term_expansion/2, term_expansion/4, goal_expansion/2, goal_expansion/4,
                    '$tabled'/2, '$table_mode'/3, '$table_update'/4 ]),
    \+ sub_atom(Name, 0, _, _, '$wrap$').

% Retain only declarative directives. Split predicate declarations so that
% a declaration of a build-only predicate cannot introduce it at runtime.
runtime_declaration(Module:op(Priority, Type, Names), Module, none,
                    op(Priority, Type, Names)).
runtime_declaration(Module:Directive, Target, PI, Runtime) :-
    compound(Directive),
    compound_name_arguments(Directive, Kind, [Spec]),
    memberchk(Kind, [dynamic, multifile, discontiguous, thread_local, volatile,
                     public, meta_predicate, module_transparent, table, det]),
    declaration_spec(Module, Spec, Target, PI, Part),
    runtime_predicate(PI),
    compound_name_arguments(Runtime, Kind, [Part]).

declaration_spec(Module, Spec, Target, PI, Part) :-
    nonvar(Spec),
    declaration_part(Module, Spec, Target, PI, Part).

declaration_part(_, Module:Spec, Target, PI, Part) :-
    !,
    atom(Module),
    declaration_spec(Module, Spec, Target, PI, Part).
declaration_part(Module, (Left, Right), Target, PI, Part) :-
    !,
    (   declaration_spec(Module, Left, Target, PI, Part)
    ;   declaration_spec(Module, Right, Target, PI, Part)
    ).
declaration_part(Module, Specs, Target, PI, Part) :-
    is_list(Specs),
    !,
    member(Spec, Specs),
    declaration_spec(Module, Spec, Target, PI, Part).
declaration_part(Module, as(Spec, Options), Target, PI, as(Part, Options)) :-
    !,
    declaration_spec(Module, Spec, Target, PI, Part).
declaration_part(Module, Name/Arity, Module, Name/Arity, Name/Arity) :-
    !,
    atom(Name), integer(Arity).
declaration_part(Module, Name//Arity, Module, Name/Expanded, Name//Arity) :-
    !,
    atom(Name), integer(Arity), Expanded is Arity + 2.
declaration_part(Module, Spec, Module, Name/Arity, Spec) :-
    callable(Spec),
    functor(Spec, Name, Arity).

% Only clauses physically written in the runtime source file (including their
% compiled expansions) belong to this artifact. source_file/2 alone also
% enumerates administrative predicates and multifile clauses from other files.
runtime_helpers(File, ScriptModule, runtime_metadata(Declarations, Aliases), Helpers) :-
    findall(Module:PI,
            ( source_file(Module:Head, File),
              ( Module == ScriptModule -> true ; module_property(Module, class(user)) ),
              functor(Head, Name, Arity), PI = Name/Arity,
              runtime_predicate(PI)
            ),
            Source0),
    sort(Source0, Source),
    findall(Module:PI,
            ( member(declaration(Module, PI, _), Declarations),
              PI \== none,
              ( Module == ScriptModule -> true ; memberchk(Module:PI, Source) )
            ),
            Declared),
    append(Source, Declared, Predicates0),
    sort(Predicates0, Predicates),
    findall(Module, (member(Module:_, Predicates); Module = ScriptModule), Modules0),
    sort(Modules0, Modules),
    findall(Runtime,
            ( member(Module, Modules),
              collect_module(Module, File, Predicates, Declarations, Aliases, Runtime),
              Runtime = runtime_module(_, Directives, Clauses),
              ( Directives \== [] -> true
              ; Clauses \== [] -> true
              ; module_property(Module, file(File)) )
            ),
            Helpers).

collect_module(Module, File, Predicates, Declarations, Aliases,
               runtime_module(Module, Directives, Clauses)) :-
    findall(PI-Refs,
            ( member(Module:PI, Predicates),
              PI = Name/Arity, functor(Head, Name, Arity),
              findall(Ref,
                      ( clause(Module:Head, _, Ref),
                        clause_property(Ref, file(File)),
                        clause_property(Ref, source(File)),
                        \+ import_alias_clause(Module, PI, Ref, Aliases)
                      ),
                      Refs),
              ( Refs \== [] -> true ; \+ memberchk(alias(Module, PI, _), Aliases) )
            ),
            Clauses),
    findall(Directive,
            ( member(declaration(Module, PI, Directive), Declarations),
              ( PI == none ; memberchk(PI-_, Clauses) )
            ),
            Written),
    findall(Directive,
            ( member(PI-Refs, Clauses),
              predicate_declaration(Module, PI, Refs, Directive)
            ),
            Properties),
    findall(op(Priority, Type, Name),
            ( member('$exported_op'/3-Refs, Clauses),
              member(Ref, Refs),
              clause(Module:'$exported_op'(Priority, Type, Name), true, Ref)
            ), Operators),
    append([Written, Properties, Operators], All),
    list_to_set(All, Directives).

import_alias_clause(Module, PI, Ref, Aliases) :-
    member(alias(Module, PI, Line), Aliases),
    clause_property(Ref, line_count(Line)).

% The QLF stores the compiled clauses, including predicate flags, but
% meta-predicate templates and declarations of empty predicates need to be
% recorded explicitly. Export only runtime predicates.
predicate_declaration(Module, Name/Arity, Refs, Directive) :-
    functor(Head, Name, Arity),
    (   predicate_property(Module:Head, exported),
        Directive = export(Name/Arity)
    ;   predicate_property(Module:Head, meta_predicate(Template)),
        Directive = meta_predicate(Template)
    ;   predicate_property(Module:Head, transparent),
        \+ predicate_property(Module:Head, meta_predicate(_)),
        Directive = module_transparent(Name/Arity)
    ;   Refs == [],
        empty_declaration(Module:Head, Name/Arity, Directive)
    ).

empty_declaration(Head, PI, thread_local(PI)) :-
    predicate_property(Head, thread_local).
empty_declaration(Head, PI, dynamic(PI)) :-
    predicate_property(Head, dynamic),
    \+ predicate_property(Head, thread_local).
empty_declaration(Head, PI, multifile(PI)) :-
    predicate_property(Head, multifile).

% Use the pinned SWI QLF writer on already compiled clauses, preserving
% their expansion, module and source location. Replay structural
% declarations with the saved code.
save_include_qlf(Qlf, File-Parts) :-
    setup_call_cleanup(
        system:'$qlf_open'(Qlf),
        save_helpers(File, Parts),
        system:'$qlf_close').

save_grader_qlf(Qlf, File-Parts) :-
    setup_call_cleanup(
        system:'$qlf_open'(Qlf),
        setup_call_cleanup(
            system:'$qlf_start_module'(dp_swipl_compiled_grader),
            ( save_cases, ( Parts == [] -> true ; save_helpers(File, Parts) ) ),
            system:'$qlf_end_part'),
        system:'$qlf_close').

save_cases :-
    forall(( member(Name/Arity, [runtime_case/2, runtime_context/1, runtime_imports/2]),
             functor(Head, Name, Arity),
             clause(dp_swipl_compiled_grader:Head, _, Ref)
           ),
           save_clause(Ref)).

save_helpers(File, Helpers) :-
    setup_call_cleanup(
        system:'$qlf_start_file'(File),
        maplist(save_module, Helpers),
        system:'$qlf_end_part').

save_module(runtime_module(Module, Directives, Predicates)) :-
    setup_call_cleanup(
        system:'$qlf_start_sub_module'(Module),
        ( forall(member(Directive, Directives),
                 system:'$add_directive_wic'(Module:Directive)),
          forall(( member(_-Refs, Predicates), member(Ref, Refs) ),
                 save_clause(Ref))
        ),
        system:'$qlf_end_part').

save_clause(Ref) :-
    (   system:'$qlf_assert_clause'(Ref, development)
    ->  true
    ;   clause_property(Ref, predicate(PI)),
        throw(error(grader_qlf_clause(PI), _))
    ).

prolog:error_message(grader_qlf_clause(PI)) -->
    ['Could not write compiled grader clause ~q.'-[PI]].
