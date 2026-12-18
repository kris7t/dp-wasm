:- module(dp_prolog_grader_compiler,
          [ compile_tests/5, compile_build/2,
            checked_load/1, verify_grader_qlf/2 ]).

:- use_module(library(apply), [maplist/2, maplist/3]).
:- use_module(library(json), [json_write_dict/3]).
:- use_module(bridge_io, [parse_message/2]).
:- use_module(grader, []).
:- use_module(grader_qlf, [runtime_declaration/4, runtime_helpers/4, save_grader_qlf/3]).

:- meta_predicate checked_load(0).
:- multifile user:term_expansion/2, user:message_hook/3.
:- multifile prolog:error_message//1.
:- thread_local compiling_script/1, loading_grader/0, load_problem/1, script_import/3,
                script_declaration/3, script_alias/3.

%!  compile_tests(+Script, +CompileOnly, +Include, -Plan, -Cases) is det.
%
%   Run in a fresh grader build VM. The two support file lists are loaded
%   before the script. The result contains only prepared case data.
compile_tests(Script, CompileOnly, Include, Plan, Cases) :-
    compile_tests(Script, CompileOnly, Include, Plan, Cases, _, _).

compile_tests(Script, CompileOnly, Include, Plan, Cases, Imports,
              runtime_metadata(Declarations, Aliases)) :-
    absolute_file_name(Script, File, [access(read)]),
    maplist(source_path, CompileOnly, BuildFiles),
    maplist(source_path, Include, RuntimeFiles),
    maplist(check_runtime_file(BuildFiles, File), RuntimeFiles),
    setup_call_cleanup(
        clear_script_metadata,
        ( checked_load(load_grader(File, BuildFiles, RuntimeFiles)),
          findall(Module:Directive,
                  (script_import(Module, Origin, Directive),
                   runtime_import(Origin, RuntimeFiles)),
                  Imports0),
          list_to_set(Imports0, Imports),
          findall(declaration(Module, PI, Directive),
                  script_declaration(Module, PI, Directive), Declarations),
          findall(alias(Module, PI, Line), script_alias(Module, PI, Line), Aliases)
        ),
        clear_script_metadata),
    script_module(File, Module),
    file_base_name(File, Name),
    grader:collect_registrations(
        dp_prolog_grader_compiler:register_script(Module, File, Name),
        Cases),
    maplist(case_plan, Cases, Plan).

clear_script_metadata :-
    retractall(script_import(_, _, _)),
    retractall(script_declaration(_, _, _)),
    retractall(script_alias(_, _, _)).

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
    parse_message(Input, [Script, CompileOnly, Include, OutputSource]),
    compile_tests(Script, CompileOnly, Include, Plan, Cases, Imports, Metadata),
    source_path(Script, ScriptFile),
    script_module(ScriptFile, ScriptModule),
    runtime_helpers(ScriptFile, ScriptModule, Metadata, Helpers),
    atom_string(Source, OutputSource),
    setup_call_cleanup(
        open(Source, write, Stream, [encoding(utf8)]),
        write_runtime_source(Stream, Imports, Cases, Helpers),
        close(Stream)),
    % Give generated facts the system import chain, outside grader macros.
    set_module(dp_swipl_compiled_grader:base(system)),
    checked_load(load_files(dp_swipl_compiled_grader:Source, [imports([]), if(true)])),
    verify_generated_predicates(Source),
    file_name_extension(Base, pl, Source),
    file_name_extension(Base, qlf, Qlf),
    save_grader_qlf(Qlf, ScriptFile, Helpers),
    (   Helpers == [] -> ExpectedSources = [Source] ; ExpectedSources = [Source, ScriptFile] ),
    verify_grader_qlf_sources(Qlf, ExpectedSources).

write_runtime_source(Stream, Imports, Cases, Helpers) :-
    write_source_term(Stream,
                      (:- module(dp_swipl_compiled_grader,
                                 [runtime_case/2, runtime_context/1, runtime_imports/1]))),
    % The module declaration assigns the normal source-file import chain.
    write_source_term(Stream, (:- set_module(base(system)))),
    write_source_term(Stream, runtime_imports(Imports)),
    findall(Module, ( member(compiled_case(_, _, Module:_, _, _), Cases)
                    ; member(runtime_module(Module, _, _), Helpers)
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
                       dp_swipl_compiled_grader:runtime_imports/1]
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
note_script_import((:- Directive)) :-
    source_location(Script, Line),
    compiling_script(Script),
    prolog_load_context(module, Module),
    import_directive(Directive, Spec, Imports),
    forall(import_alias(Imports, PI), assertz(script_alias(Module, PI, Line))),
    forall(( import_spec(Spec, FileSpec),
             absolute_file_name(FileSpec, File,
                                [relative_to(Script), file_type(prolog), access(read),
                                 file_errors(fail)])
           ),
           ( resolve_import(File, Imports, Resolved),
             assertz(script_import(Module, File, Resolved))
           )).

note_script_declaration((:- Directive)) :-
    source_location(Script, _),
    compiling_script(Script),
    prolog_load_context(module, Module),
    forall(runtime_declaration(Module:Directive, Target, PI, Runtime),
           assertz(script_declaration(Target, PI, Runtime))).

import_directive(use_module(Spec), Spec, all).
import_directive(use_module(Spec, Imports), Spec, only(Imports)).

% SWI emits a local forwarding clause for a renamed import. The runtime
% import recreates permitted aliases, and aliases of compile-only imports
% must stay in the build VM.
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

resolve_import(File, all, use_module(File)).
resolve_import(File, only(Imports), use_module(File, Imports)).

runtime_import(File, RuntimeFiles) :-
    (   memberchk(File, RuntimeFiles)
    ->  true
    ;   source_file(grader:register_test(_, _, _), File)
    ->  true
    ;   current_prolog_flag(home, Home),
        atom_concat(Home, '/library/', Prefix),
        atom_concat(Prefix, _, File)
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
    dp_prolog_grader_compiler:note_script_import(Term),
    fail.
user:term_expansion(Term, _) :-
    dp_prolog_grader_compiler:note_script_declaration(Term),
    fail.

prolog:error_message(grader_build_hook(failed)) -->
    ['The build hook failed.'].
prolog:error_message(grader_source(Problem)) -->
    { message_to_string(Problem, Message) },
    ['~s'-[Message]].
