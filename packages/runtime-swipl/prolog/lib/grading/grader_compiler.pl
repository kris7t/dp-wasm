:- module(dp_prolog_grader_compiler,
          [ compile_tests/5, compile_build/2,
            checked_load/1, verify_grader_qlf/2 ]).

:- use_module(library(apply), [maplist/2, maplist/3]).
:- use_module(library(json), [json_write_dict/3]).
:- use_module('../shared/bridge_io', [parse_message/2]).
:- use_module(grader, []).
:- use_module(grader_qlf, [runtime_declaration/4, runtime_helpers/4, save_grader_qlf/2,
                           save_include_qlf/2]).

:- meta_predicate checked_load(0).
:- multifile user:term_expansion/2, user:message_hook/3.
:- multifile prolog:error_message//1.
:- thread_local compiling_script/1, loading_grader/0, load_problem/1, source_import/4,
                source_declaration/4, excluded_alias/4, packaging_file/1, finished_file/1.

%!  compile_tests(+Script, +CompileOnly, +Include, -Plan, -Cases) is det.
%
%   Run in a fresh grader build VM. The two support file lists are loaded
%   before the script. The result contains only prepared case data.
compile_tests(Script, CompileOnly, Include, Plan, Cases) :-
    compile_tests(Script, CompileOnly, Include, Plan, Cases, _, _).

compile_tests(Script, CompileOnly, Include, Plan, Cases, Imports,
              Metadata) :-
    absolute_file_name(Script, File, [access(read)]),
    maplist(source_path, CompileOnly, BuildFiles),
    maplist(source_path, Include, RuntimeFiles),
    maplist(check_runtime_file(BuildFiles, File), RuntimeFiles),
    append(RuntimeFiles, [File], PackageFiles),
    setup_call_cleanup(
        maplist(assert_packaging_file, PackageFiles),
        ( checked_load(load_grader(File, BuildFiles, RuntimeFiles)),
          findall(Runtime,
                  ( finished_file(Importer),
                    source_import(Importer, Module, Origin, Directive),
                    runtime_import(Module, Origin, Directive, PackageFiles, Runtime)
                  ),
                  Imports0),
          list_to_set(Imports0, Imports),
          findall(File0-runtime_metadata(Declarations, Aliases),
                  ( member(File0, PackageFiles),
                    findall(declaration(Module, PI, Directive),
                            source_declaration(File0, Module, PI, Directive), Declarations),
                    findall(alias(Module, PI, Line),
                            excluded_alias(File0, Module, PI, Line), Aliases)
                  ), Metadata)
        ),
        clear_source_metadata),
    script_module(File, Module),
    file_base_name(File, Name),
    grader:collect_registrations(
        dp_prolog_grader_compiler:register_script(Module, File, Name),
        Cases),
    maplist(case_plan, Cases, Plan).

assert_packaging_file(File) :- assertz(packaging_file(File)).

clear_source_metadata :-
    retractall(packaging_file(_)),
    retractall(source_import(_, _, _, _)),
    retractall(finished_file(_)),
    retractall(source_declaration(_, _, _, _)),
    retractall(excluded_alias(_, _, _, _)).

source_path(Source, File) :-
    absolute_file_name(Source, File, [access(read)]).

check_runtime_file(BuildFiles, Script, File) :-
    (   (File == Script ; memberchk(File, BuildFiles))
    ->  throw(error(permission_error(include, build_only_source, File), _))
    ;   true
    ).

checked_load(Goal) :-
    setup_call_cleanup(
        assertz(loading_grader, Loading),
        (call(Goal), check_load_problem),
        ( erase(Loading), retractall(load_problem(_)) )).

compile_build(Input, Output) :-
    catch(( compile_prepared(Input, Plan),
            Reply = ["ok", Plan]
          ),
          Error,
          ( message_to_string(Error, Text),
            Reply = ["error", Text]
          )),
    with_output_to(string(Output), json_write_dict(current_output, Reply, [width(0)])).

compile_prepared(Input, Plan) :-
    parse_message(Input, [Script, CompileOnly, Include, OutputSource, ModulePaths]),
    compile_tests(Script, CompileOnly, Include, Plan, Cases, Imports, Metadata),
    maplist(collect_runtime_helpers, Metadata, Helpers),
    same_length(Include, Included),
    append(Included, [File-ScriptHelpers], Helpers),
    maplist(save_include, ModulePaths, Included),
    findall(Path, member(Path-_, Included), IncludeSources),
    atom_string(Source, OutputSource),
    setup_call_cleanup(
        open(Source, write, Stream, [encoding(utf8)]),
        write_runtime_source(Stream, IncludeSources, Imports, Cases, ScriptHelpers),
        close(Stream)),
    % Give generated facts the system import chain, outside grader macros.
    set_module(dp_swipl_compiled_grader:base(system)),
    % QLF embeds the modification time of the generated source.
    checked_load(load_files(dp_swipl_compiled_grader:Source,
                            [imports([]), if(true), modified(0.0)])),
    verify_generated_predicates(Source),
    file_name_extension(Base, pl, Source),
    file_name_extension(Base, qlf, Qlf),
    save_grader_qlf(Qlf, File-ScriptHelpers),
    ( ScriptHelpers == [] -> Sources = [Source] ; Sources = [Source, File] ),
    verify_grader_qlf_sources(Qlf, Sources).

save_include(Path, File-Parts) :-
    atom_string(Qlf, Path),
    save_include_qlf(Qlf, File-Parts),
    verify_grader_qlf(Qlf, File).

collect_runtime_helpers(File-Metadata, File-Helpers) :-
    script_module(File, Module),
    runtime_helpers(File, Module, Metadata, Helpers).

write_runtime_source(Stream, IncludeSources, Imports, Cases, ScriptHelpers) :-
    write_source_term(Stream,
                      (:- module(dp_swipl_compiled_grader,
                                 [runtime_case/2, runtime_context/1, runtime_imports/2]))),
    % The module declaration assigns the normal source-file import chain.
    write_source_term(Stream, (:- set_module(base(system)))),
    write_source_term(Stream, runtime_imports(IncludeSources, Imports)),
    findall(Module, ( member(compiled_case(_, _, Module:_, _, _), Cases)
                    ; member(runtime_module(Module, _, _), ScriptHelpers)
                    ), Modules),
    sort(Modules, Contexts),
    write_source_term(Stream, runtime_context(Contexts)),
    (   Cases == []
    ->  write_source_term(Stream, (runtime_case(_, _) :- fail))
    ;   forall(nth0(Index, Cases, Case),
               write_source_term(Stream, runtime_case(Index, Case)))
    ).

% The pinned SWI build exposes the source table without loading the QLF.
verify_grader_qlf(Qlf, Source) :-
    verify_grader_qlf_sources(Qlf, [Source]).

verify_grader_qlf_sources(Qlf, Expected) :-
    (   system:'$qlf_is_compatible'(Qlf)
    ->  true
    ;   throw(error(domain_error(compatible_grader_qlf, Qlf), _))
    ),
    system:'$qlf_sources'(Qlf, Sources),
    findall(File, member(source(File, _), Sources), Files),
    sort(Files, Sorted), sort(Expected, Allowed),
    (   Sorted == Allowed
    ->  true
    ;   throw(error(domain_error(grader_qlf_sources, Sources), _))
    ).

verify_generated_predicates(Source) :-
    findall(Module:Name/Arity,
            (source_file(Module:Head, Source), functor(Head, Name, Arity)),
            Predicates0),
    sort(Predicates0, Predicates),
    (   Predicates == [dp_swipl_compiled_grader:runtime_case/2,
                       dp_swipl_compiled_grader:runtime_context/1,
                       dp_swipl_compiled_grader:runtime_imports/2]
    ->  true
    ;   throw(error(domain_error(grader_qlf_predicates, Predicates), _))
    ).

load_grader(File, CompileOnly, Include) :-
    maplist(load_file, CompileOnly),
    maplist(load_file, Include),
    setup_call_cleanup(
        assertz(compiling_script(File), Ref),
        load_file(File),
        erase(Ref)).

load_file(File) :-
    load_files(dp_prolog_grader_script:File, [imports([]), if(true)]),
    check_load_problem.

check_load_problem :-
    (   load_problem(Problem)
    ->  throw(error(grader_source(Problem), _))
    ;   true
    ).

note_load_problem(Kind, Message) :-
    loading_grader,
    load_error(Kind, Message),
    (   load_problem(_)
    ->  true
    ;   assertz(load_problem(Message))
    ).

load_error(error, _).
load_error(warning, initialization_failure(_, _)).
load_error(warning, goal_failed(directive, _)).

% Capture statically written imports before SWI processes the directives.
% Recreate only imports backed by included files or the bundled library.
note_source_import((:- Directive)) :-
    source_location(Script, Line),
    packaging_file(Script),
    prolog_load_context(module, Module),
    import_directive(Directive, Kind, Spec, Imports),
    forall(( import_spec(Spec, FileSpec),
             absolute_file_name(FileSpec, File,
                                [relative_to(Script), file_type(prolog), access(read),
                                 file_errors(fail)])
           ),
           (   ( packaging_file(File) ; bundled_import(File) )
           ->  resolve_import(Kind, File, Imports, Resolved),
               assertz(source_import(Script, Module, File, Resolved))
           ;   forall(import_alias(Imports, PI),
                      assertz(excluded_alias(Script, Module, PI, Line)))
           )).

% Finish dependencies before replaying their importers' directives. SWI may
% load an included module through a directive before its manifest entry.
note_file_end(end_of_file) :-
    source_location(File, _),
    packaging_file(File),
    (   finished_file(File) -> true ; assertz(finished_file(File)) ).

note_source_declaration((:- Directive)) :-
    source_location(Script, _),
    packaging_file(Script),
    prolog_load_context(module, Module),
    forall(runtime_declaration(Module:Directive, Target, PI, Runtime),
           assertz(source_declaration(Script, Target, PI, Runtime))).

import_directive(use_module(Spec), use_module, Spec, all).
import_directive(use_module(Spec, Imports), use_module, Spec, only(Imports)).
import_directive(reexport(Spec), reexport, Spec, all).
import_directive(reexport(Spec, Imports), reexport, Spec, only(Imports)).

% Renamed runtime imports already have compiled forwarding clauses. Only
% aliases of build-only imports must be removed from the saved code.
import_alias(only(Imports), PI) :-
    (   Imports = except(Specs) -> true ; Specs = Imports ),
    is_list(Specs),
    member(as(Original, Alias), Specs),
    atom(Alias),
    (   Original = _/Arity
    ->  integer(Arity), PI = Alias/Arity
    ;   Original = _//DcgArity,
        integer(DcgArity),
        Arity is DcgArity + 2,
        PI = Alias/Arity
    ).

import_spec(Specs, Spec) :-
    (   is_list(Specs)
    ->  member(Spec, Specs)
    ;   Spec = Specs
    ).

resolve_import(Kind, File, all, Directive) :-
    Directive =.. [Kind, File].
resolve_import(Kind, File, only(Imports), Directive) :-
    Directive =.. [Kind, File, Imports].

runtime_import(Module, File, Directive, RuntimeFiles, Runtime) :-
    import_directive(Directive, Kind, _, Imports),
    (   grader_library(File)
    ->  Origin = grader, Load = true
    ;   module_property(Origin, file(File)),
        memberchk(File, RuntimeFiles)
    ->  Load = true
    ;   bundled_import(File),
        module_property(Origin, file(File)),
        Load = Module:use_module(File, [])
    ),
    (   Kind == reexport
    ->  Reexport = true
    ;   Reexport = false
    ),
    Runtime = dp_swipl_cases:restore_imports(Load, Module, Origin, Imports, Reexport).

bundled_import(File) :-
    (   grader_library(File)
    ->  true
    ;   current_prolog_flag(home, Home),
        atom_concat(Home, '/library/', Prefix),
        atom_concat(Prefix, _, File)
    ).

% The compiled library resolves to grader.qlf, while SWI retains the
% original grader.pl source path on its already loaded module.
grader_library(File) :-
    module_property(grader, file(Source)),
    (   File == Source
    ;   file_name_extension(Base, pl, Source),
        file_name_extension(Base, qlf, File)
    ).

expand_test((test(Name) :- Body), Expanded) :-
    expand_test((test(Name, []) :- Body), Expanded).
expand_test((test(Name, Options) :- Body),
            [ (:- discontiguous('$dp_test_declaration'/4)),
              '$dp_test_declaration'(source(File, Line), Name, ExpandedOptions, Expanded)
            ]) :-
    source_location(Path, Line),
    compiling_script(Path),
    file_base_name(Path, File),
    prolog_load_context(module, Module),
    Module:expand_goal(Body, Expanded),
    (   is_list(Options)
    ->  maplist(expand_test_option(Module), Options, ExpandedOptions)
    ;   ExpandedOptions = Options
    ).

expand_test_option(Module, Option, Expanded) :-
    (   nonvar(Option), Option = true(Goal)
    ->  Module:expand_goal(Goal, Check), Expanded = true(Check)
    ;   Expanded = Option
    ).

script_module(File, Module) :-
    (   module_property(Declared, file(File))
    ->  Module = Declared
    ;   Module = dp_prolog_grader_script
    ).

register_script(Module, File, Name) :-
    (   current_predicate(Module:'$dp_test_declaration'/4)
    ->  forall(Module:'$dp_test_declaration'(Site, Test, Options, Body),
               grader:register_test_at(Site, Test, Module:Options, Module:Body))
    ;   true
    ),
    (   predicate_property(Module:build_tests, file(File))
    ->  grader:at_site(build_tests(Name), dp_prolog_grader_compiler:call_build_hook(Module))
    ;   true
    ).

call_build_hook(Module) :-
    (   Module:build_tests
    ->  true
    ;   throw(error(grader_build_hook(failed), _))
    ).

case_plan(compiled_case(Plan, _, _, _, _), Plan).

write_source_term(Stream, Term) :-
    write_term(Stream, Term,
               [quoted(true), ignore_ops(true), numbervars(false), fullstop(true), nl(true)]).

% SWI can report an error and still succeed at loading a file.
user:message_hook(Message, Kind, _) :-
    dp_prolog_grader_compiler:note_load_problem(Kind, Message),
    fail.

user:term_expansion(Term, Expanded) :-
    dp_prolog_grader_compiler:expand_test(Term, Expanded).
user:term_expansion(Term, _) :-
    dp_prolog_grader_compiler:note_file_end(Term),
    fail.
user:term_expansion(Term, _) :-
    dp_prolog_grader_compiler:note_source_import(Term),
    fail.
user:term_expansion(Term, _) :-
    dp_prolog_grader_compiler:note_source_declaration(Term),
    fail.

prolog:error_message(grader_build_hook(failed)) -->
    ['The build hook failed.'].
prolog:error_message(grader_source(Problem)) -->
    { message_to_string(Problem, Message) },
    ['~s'-[Message]].
