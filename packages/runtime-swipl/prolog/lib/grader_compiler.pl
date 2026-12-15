:- module(dp_prolog_grader_compiler,
          [ compile_tests/5, compile_artifact/2, compile_build/2, write_cases/2,
            checked_load/1 ]).

:- use_module(library(apply), [maplist/2, maplist/3]).
:- use_module(library(json), [json_write_dict/3]).
:- use_module(bridge_io, [parse_message/2]).
:- use_module(grader, []).

:- meta_predicate checked_load(0).
:- multifile user:term_expansion/2, user:message_hook/3.
:- multifile prolog:error_message//1.
:- thread_local compiling_script/1, loading_grader/0, load_problem/1.

%!  compile_tests(+Script, +CompileOnly, +Include, -Plan, -Cases) is det.
%
%   Run in a fresh grader build VM. The two support file lists are loaded
%   before the script. The result contains only prepared case data.
compile_tests(Script, CompileOnly, Include, Plan, Cases) :-
    absolute_file_name(Script, File, [access(read)]),
    checked_load(load_grader(File, CompileOnly, Include)),
    script_module(File, Module),
    file_base_name(File, Name),
    grader:collect_registrations(
        dp_prolog_grader_compiler:register_script(Module, File, Name),
        Cases),
    maplist(case_plan, Cases, Plan).

checked_load(Goal) :-
    setup_call_cleanup(
        assertz(loading_grader, Loading),
        (call(Goal), check_load_problem),
        ( erase(Loading), retractall(load_problem(_)) )).

% Source files keep their normal Prolog paths. The artifact is returned
% directly to the host as text.
compile_artifact(Input, Artifact) :-
    compile_prepared(Input, _, Artifact).

compile_build(Input, Output) :-
    catch(( compile_prepared(Input, Plan, Artifact),
            Reply = ["ok", Plan, Artifact]
          ),
          Error,
          ( message_to_string(Error, Text),
            Reply = ["error", Text]
          )),
    with_output_to(string(Output), json_write_dict(current_output, Reply, [width(0)])).

compile_prepared(Input, Plan, Artifact) :-
    parse_message(Input, [Script, CompileOnly, Include]),
    compile_tests(Script, CompileOnly, Include, Plan, Cases),
    with_output_to(string(Artifact), write_cases(current_output, Cases)).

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

%!  write_cases(+Stream, +Cases) is det.
%
%   Write a data term for a fresh grader VM. A single term preserves
%   variable sharing across each body, expectation, and feedback value.
write_cases(Stream, Cases) :-
    write_term(Stream, Cases,
               [quoted(true), ignore_ops(true), numbervars(false), fullstop(true), nl(true)]).

% SWI can report an error and still succeed at loading a file.
user:message_hook(Message, Kind, _) :-
    dp_prolog_grader_compiler:note_load_problem(Kind, Message),
    fail.

user:term_expansion(Term, Expanded) :-
    dp_prolog_grader_compiler:expand_test(Term, Expanded).

prolog:error_message(grader_build_hook(failed)) -->
    ['The build hook failed.'].
prolog:error_message(grader_source(Problem)) -->
    { message_to_string(Problem, Message) },
    ['~s'-[Message]].
