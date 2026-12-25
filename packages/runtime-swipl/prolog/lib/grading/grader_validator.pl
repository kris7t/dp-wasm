:- module(dp_swipl_grader_validator, [validate_artifact/2]).

:- use_module(library(prolog_codewalk), [prolog_walk_code/1]).
:- use_module(library(json), [json_write_dict/3]).
:- use_module(grader_cases, [load_files_for_cases/2]).
:- use_module('../shared/bridge_io', [parse_message/2]).
:- use_module(grader_compiler, [checked_load/1]).

:- multifile prolog:called_by/4, prolog:error_message//1.

% Validate the saved clauses in a fresh VM, including goals stored as data
% in prepared cases. No prepared test or runtime helper is executed.
validate_artifact(Input, Output) :-
    catch(( checked_load(validate(Input, Plan)),
            Reply = ["ok", Plan]
          ),
          Error,
          ( message_to_string(Error, Text),
            Reply = ["error", Text]
          )),
    with_output_to(string(Output), json_write_dict(current_output, Reply, [width(0)])).

validate(Input, Plan) :-
    parse_message(Input, Paths),
    load_files_for_cases(Paths, Includes),
    Paths = [Script|_],
    system:'$qlf_sources'(Script, Sources),
    findall(Ref,
            ( ( member(File, Includes) ; member(source(File, _), Sources) ),
              source_file(Module:Head, File),
              Module \== dp_swipl_compiled_grader,
              clause(Module:Head, _, Ref),
              clause_property(Ref, file(File)),
              clause_property(Ref, source(File))
            ), Helpers),
    findall(Test, dp_swipl_compiled_grader:runtime_case(_, compiled_case(Test, _, _, _, _)),
            Plan),
    prolog_walk_code([clauses(Helpers), source(false), undefined(trace),
                      trace_reference(_:call(_)), infer_meta_predicates(false),
                      on_trace(inspect_helper_goal)]),
    forall(dp_swipl_compiled_grader:runtime_case(_, Case), validate_case(Case)).

% Use the pinned code walker's goal traversal directly on the case facts.
% A prepared case can contain large captured data. No temporary clauses or
% recompilation of the test bodies are needed for validation.
validate_case(compiled_case(Plan, Site0, Module:Body, Expectation, _)) :-
    (   Site0 == unspecified -> Site = test(Plan.name) ; Site = Site0 ),
    validate_goal(Body, Module, Site),
    (   Expectation = true(Check)
    ->  validate_goal(Check, Module, Site)
    ;   true
    ).

validate_goal(Goal, Module, Site) :-
    prolog_codewalk:make_walk_option(
        [source(false), undefined(trace), trace_reference(_:call(_)),
         infer_meta_predicates(false),
         on_trace(dp_swipl_grader_validator:inspect_case_goal(Site))],
        Options, _),
    prolog_codewalk:walk_called_by_body(Goal, Module, Options).

inspect_helper_goal(Goal, _, Location) :-
    (   Location = clause(Ref)
    ;   Location = clause_term_position(Ref, _)
    ),
    !,
    clause_property(Ref, file(File)),
    ( clause_property(Ref, line_count(Line)) -> true ; Line = 0 ),
    inspect_goal(Goal, source(File, Line)).

inspect_case_goal(Site, Goal, _, _) :-
    inspect_goal(Goal, Site).

% SWI's walker skips call/1, which often has a dynamically computed body.
% Trace it explicitly to inspect a statically visible goal argument.
inspect_goal(Module:call(Goal), Site) :-
    !,
    (   nonvar(Goal),
        predicate_property(Module:call(Goal), built_in)
    ->  validate_goal(Goal, Module, Site)
    ;   true
    ).
inspect_goal(Goal, Site) :-
    strip_module(Goal, Module, Head),
    functor(Head, Name, Arity),
    throw(error(grader_build(Site, error(existence_error(procedure, Module:Name/Arity), _)), _)).

% Options are module-sensitive data. Tell SWI's code walker about the
% grader goals that the bridge and assertion API may invoke.
prolog:called_by(require(Check, Action), dp_swipl_verdict, Module, Goals) :-
    (   handler_goal(Module, Action, Goal)
    ->  Goals = [Check, Goal]
    ;   Goals = [Check]
    ).
prolog:called_by(Call, dp_swipl_grader, Module, Goals) :-
    transfer_options(Call, Options, Kind),
    strip_module(Module:Options, Caller, List),
    is_list(List),
    findall(Goal,
            ( member(Option, List),
              compound(Option),
              compound_name_arguments(Option, Name, Args),
              memberchk(Name, [Kind, on_vm_failure]),
              ( Args = [Action] ; Name \== on_mismatch, Args = [_, Action] ),
              handler_goal(Caller, Action, Goal)
            ), Goals).

transfer_options(student_call(_, Options), Options, on_exception).
transfer_options(student_call_ignoring(_, Options, _), Options, on_exception).
transfer_options(student_fetch(_, _, Options), Options, on_mismatch).
transfer_options(student_fetch_ignoring(_, _, Options, _), Options, on_mismatch).

handler_goal(Module, Action, Module:Action) :-
    nonvar(Action),
    strip_module(Module:Action, _, Plain),
    \+ string(Plain).

prolog:error_message(grader_build(test(Name), Error)) -->
    { message_to_string(Error, Message) },
    ['Test ~s: ~s'-[Name, Message]].
