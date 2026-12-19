:- module(grader, [register_test/3]).

:- reexport(grader_bridge,
            [student_call/1, student_call/2, student_fetch/2, student_fetch/3, detach/2, rethrow_student/1]).
:- reexport(grader_verdict,
            [finish_test/1, pass/0, fail_test/0, fail_test/1, score/1, score/2,
             require/1, require/2]).

:- use_module(library(apply), [maplist/3]).
:- use_module(library(error), [must_be/2]).
:- use_module(grader_verdict, [feedback_value/2]).

:- meta_predicate register_test(?, :, 0).
:- meta_predicate collect_registrations(0, -).
:- meta_predicate at_site(+, 0).

:- thread_local registration_open/0, registered_batch/1.
:- multifile prolog:error_message//1.
:- multifile user:goal_expansion/2.

% Actions are stored as data, so SWI's ordinary expansion of meta-goals
% misses calls inside them. Expand just the goal positions while the reader
% still knows which variables were written as bare underscores.
expand_transfer_goal(require(Check, Action), require(Check, Expanded)) :-
    prolog_load_context(module, Caller),
    predicate_property(Caller:require(_, _), imported_from(dp_swipl_verdict)),
    expand_action(Caller, Action, Expanded),
    Expanded \== Action.
expand_transfer_goal(student_call(Goal),
                     dp_swipl_grader:student_call_ignoring(Goal, Options, Anonymous)) :-
    expand_transfer(student_call(_), Goal, [], Options, Anonymous).
expand_transfer_goal(student_call(Goal, Options),
                     dp_swipl_grader:student_call_ignoring(Goal, Actions, Anonymous)) :-
    expand_transfer(student_call(_, _), Goal, Options, Actions, Anonymous).
expand_transfer_goal(student_fetch(H, Pattern),
                     dp_swipl_grader:student_fetch_ignoring(H, Pattern, Options, Anonymous)) :-
    expand_transfer(student_fetch(_, _), Pattern, [], Options, Anonymous).
expand_transfer_goal(student_fetch(H, Pattern, Options),
                     dp_swipl_grader:student_fetch_ignoring(H, Pattern, Actions, Anonymous)) :-
    expand_transfer(student_fetch(_, _, _), Pattern, Options, Actions, Anonymous).

expand_transfer(Head, Term, Options, Caller:Actions, Anonymous) :-
    prolog_load_context(module, Caller),
    predicate_property(Caller:Head, imported_from(dp_swipl_grader)),
    prolog_load_context(variable_names, Names),
    term_variables(Term, Vars),
    include(anonymous(Names), Vars, Anonymous),
    (   is_list(Options)
    ->  maplist(expand_option(Caller), Options, Actions)
    ;   Actions = Options
    ),
    ( Anonymous \== [] -> true ; Actions \== Options ).

expand_option(Caller, Option, Expanded) :-
    (   compound(Option),
        compound_name_arguments(Option, Name, Args),
        memberchk(Name, [on_exception, on_mismatch, on_vm_failure]),
        ( Args = [Action], New = [Goal] ; Args = [Pattern, Action], New = [Pattern, Goal] )
    ->  expand_action(Caller, Action, Goal),
        compound_name_arguments(Expanded, Name, New)
    ;   Expanded = Option
    ).

expand_action(Caller, Action, Expanded) :-
    ( compound(Action) -> Caller:expand_goal(Action, Expanded) ; Expanded = Action ).

anonymous(Names, Var) :-
    \+ (member(_=Named, Names), Named == Var).

%!  register_test(?Name, :Options, :Body) is det.
%
%   Expand a declaration into independent cases in generator order. Keep
%   the body and its expectation together when copying free variables.
register_test(Name, Options, Body) :-
    register_test_at(unspecified, Name, Options, Body).

register_test_at(Site, Name, QualifiedOptions, Body) :-
    (   registration_open
    ->  true
    ;   throw(error(permission_error(register, test, Name), _))
    ),
    at_site(Site, register_batch(Site, Name, QualifiedOptions, Body)).

register_batch(Site, Name, QualifiedOptions, Body) :-
    strip_module(QualifiedOptions, Build, Options),
    must_be(list, Options),
    maplist(test_option, Options, Pairs),
    dict_create(Settings, options, Pairs),
    setting(Settings, forall, true, Generator),
    findall(Case,
            ( call(Build:Generator),
              prepare_case(Build, Site, Name, Settings, Body, Case)
            ),
            Cases),
    assertz(registered_batch(Cases)).

test_option(Option, Key-Value) :-
    (   nonvar(Option),
        option_value(Option, Key, Value)
    ->  true
    ;   throw(error(domain_error(grader_test_option, Option), _))
    ).

option_value(forall(Goal), forall, Goal).
option_value(prepare(Goal), prepare, Goal).
option_value(max_score(Score), max_score, Score).
option_value(required(Score), required, Score).
option_value(timeout(Duration), timeout, Duration).
option_value(grader_timeout(Duration), grader_timeout, Duration).
option_value(feedback(Feedback), feedback, feedback(Feedback)).
option_value(true(Goal), expectation, true(Goal)).
option_value(all(Comparison), expectation, all(Comparison)).
option_value(set(Comparison), expectation, set(Comparison)).
option_value(fail, expectation, fail).

setting(Settings, Key, Default, Value) :-
    (   get_dict(Key, Settings, Value)
    ->  true
    ;   Value = Default
    ).

prepare_case(Build, Site, Name, Settings, Body, Case) :-
    (   ground(Name), acyclic_term(Name)
    ->  true
    ;   throw(error(domain_error(ground_test_name, Name), _))
    ),
    catch(prepare_case_(Build, Site, Name, Settings, Body, Case),
          Error,
          throw(error(grader_case(Name, Error), _))).

prepare_case_(Build, Site, Name, Settings, Body, Compiled) :-
    setting(Settings, prepare, true, Prepare),
    prepare_once(Build:Prepare),
    make_plan(Name, Settings, Plan),
    setting(Settings, expectation, true(true), Expectation),
    setting(Settings, feedback, default, Feedback),
    strip_module(Body, _, Goal),
    must_be(callable, Goal),
    check_feedback(Feedback),
    Compiled = compiled_case(Plan, Site, Body, Expectation, Feedback),
    check_captured_terms(Compiled).

prepare_once(Goal) :-
    (   call_cleanup(Goal, Deterministic = true),
        (   var(Deterministic)
        ->  throw(error(grader_prepare(nondeterministic), _))
        ;   true
        )
    ->  true
    ;   throw(error(grader_prepare(failed), _))
    ).

make_plan(Name, Settings, Plan) :-
    (   string(Name)
    ->  Text = Name
    ;   atom(Name)
    ->  atom_string(Name, Text)
    ;   term_string(Name, Text, [quoted(true)])
    ),
    setting(Settings, max_score, 1, MaxScore),
    must_be(number, MaxScore),
    findall(Key-Value,
            ( member(Key, [required, timeout, grader_timeout]),
              get_dict(Key, Settings, Value),
              check_plan_field(Key, Value)
            ),
            Optional),
    dict_create(Plan, test, [name-Text, max_score-MaxScore | Optional]).

check_plan_field(required, Value) :-
    (   Value == true
    ->  true
    ;   must_be(number, Value)
    ).
check_plan_field(timeout, Value) :-
    check_duration(Value).
check_plan_field(grader_timeout, Value) :-
    check_duration(Value).

check_duration(Value) :-
    (   string(Value)
    ->  true
    ;   must_be(integer, Value)
    ).

check_feedback(default).
check_feedback(feedback(Value)) :-
    feedback_value(Value, _).

check_captured_terms(Term) :-
    (   acyclic_term(Term), term_attvars(Term, []),
        \+ (sub_term(Part, Term), Part \== [], blob(Part, Type), Type \== text)
    ->  true
    ;   throw(error(domain_error(serializable_test_case, Term), _))
    ).

collect_registrations(Goal, Cases) :-
    setup_call_cleanup(
        open_registrations,
        ( call(Goal),
          findall(Case, (registered_batch(Batch), member(Case, Batch)), Cases)
        ),
        close_registrations).

open_registrations :-
    (   registration_open
    ->  throw(error(permission_error(open, grader_registration, nested), _))
    ;   assertz(registration_open)
    ).

close_registrations :-
    retractall(registered_batch(_)),
    retractall(registration_open).

at_site(Site, Goal) :-
    (   Site == unspecified
    ->  call(Goal)
    ;   catch(Goal, Error, throw(error(grader_build(Site, Error), _)))
    ).

prolog:error_message(grader_build(source(File, Line), Error)) -->
    { message_to_string(Error, Message) },
    ['~w:~d: ~s'-[File, Line, Message]].
prolog:error_message(grader_build(build_tests(File), Error)) -->
    { message_to_string(Error, Message) },
    ['~w: build_tests/0: ~s'-[File, Message]].
prolog:error_message(grader_case(Name, Error)) -->
    { message_to_string(Error, Message) },
    ['Test ~q: ~s'-[Name, Message]].
prolog:error_message(grader_prepare(failed)) -->
    ['The preparation goal failed.'].
prolog:error_message(grader_prepare(nondeterministic)) -->
    ['The preparation goal left a choice point.'].

% Use reader metadata to distinguish bare _ from a named singleton.
user:goal_expansion(Goal, Expanded) :-
    nonvar(Goal),
    grader:expand_transfer_goal(Goal, Expanded).
