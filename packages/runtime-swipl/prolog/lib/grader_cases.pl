:- module(dp_swipl_cases, [load_cases/1, load_support/1, start_case/1]).

:- use_module(library(apply), [maplist/2, maplist/3]).
:- use_module(library(error), [must_be/2]).
:- use_module(library(lists), [nth0/3]).
:- use_module(bridge_io, [parse_message/2, term_preview/2, limit_text/3]).
:- use_module(grader, []).
:- use_module(grader_bridge, [body_status/2, start_result/1]).
:- use_module(grader_compiler, [checked_load/1]).

:- thread_local case_at/2.
:- multifile prolog:prolog_exception_hook/5.

% The compiled artifact comes from the trusted grader build VM. The name
% and options of a case keep their variable sharing with its body.
load_cases(Artifact) :-
    setup_call_cleanup(
        open_string(Artifact, Stream),
        read_term(Stream, Cases, [module(dp_swipl_cases)]),
        close(Stream)),
    must_be(list, Cases),
    maplist(case_module, Cases, Modules),
    sort(Modules, Unique),
    maplist(import_grader, Unique),
    retractall(case_at(_, _)),
    forall(nth0(Index, Cases, Case), assertz(case_at(Index, Case))).

case_module(compiled_case(_, _, Module:_, _, _), Module) :-
    must_be(atom, Module).

import_grader(Module) :-
    Module:import(grader:student_call/1),
    Module:import(grader:student_call/2),
    Module:import(grader:fetch/2),
    Module:import(grader:fetch/3),
    Module:import(grader:detach/2).

load_support(Input) :-
    parse_message(Input, Files),
    checked_load(load_files(dp_prolog_grader_script:Files, [imports([])])).

start_case(Input) :-
    parse_message(Input, [Index, TextLimit]),
    must_be(nonneg, Index),
    must_be(positive_integer, TextLimit),
    (   case_at(Index, Case)
    ->  start_result(evaluate_case(Case, TextLimit))
    ;   throw(error(existence_error(grader_test, Index), _))
    ).

% Feedback fields on the wire use null for absence and false for
% suppression. The host chooses fallback by the shared score rounding rule.
evaluate_case(compiled_case(Plan, Site, Body, Expectation, Feedback), TextLimit,
              ["case", Max, Verdict, Override, Fallback, Diagnostic]) :-
    Max is float(Plan.max_score),
    prolog_current_frame(Frame),
    nb_setval(dp_swipl_case_catcher, Frame),
    nb_setval(dp_swipl_case_error, grader),
    catch(( expect(Expectation, Body, Max, Verdict, Explicit, Diagnostic),
            fallback_feedback(Feedback, Default)
          ),
          Error,
          case_exception(Error, Site, Feedback, Verdict, Explicit, Default, Diagnostic)),
    nb_delete(dp_swipl_case_catcher),
    nb_delete(dp_swipl_case_error),
    limit_text(Explicit, TextLimit, Override),
    limit_text(Default, TextLimit, Fallback).

% The hook runs before unwinding. Record only a student throw that reaches
% the case's own catch, so a handled student exception cannot taint a
% later grader exception.
prolog:prolog_exception_hook(_, _, _, Catcher, _) :-
    dp_swipl_cases:note_student_exception(Catcher),
    fail.

note_student_exception(Catcher) :-
    nb_current(dp_swipl_raising_student, true),
    nb_current(dp_swipl_case_catcher, Catcher),
    nb_setval(dp_swipl_case_error, student).

case_exception(Error, Site, Feedback, Verdict, @(null), Fallback, Diagnostic) :-
    term_preview(Error, Text),
    (   nb_getval(dp_swipl_case_error, student)
    ->  Verdict = ["fail"],
        fallback_feedback(Feedback, Fallback),
        format(string(Diagnostic), 'The student call threw ~s.', [Text])
    ;   Verdict = ["grader_error", Detail],
        source_error(Site, Text, Detail),
        Fallback = @(null),
        Diagnostic = @(null)
    ).

source_error(source(File, Line), Text, Detail) :-
    !,
    format(string(Detail), '~w:~d: ~s', [File, Line, Text]).
source_error(_, Text, Text).

expect(true(Check), Module:Body, _, Verdict, @(null), Diagnostic) :-
    body_status(Module:Body, Status),
    (   Status == passed
    ->  (   Module:Check
        ->  Verdict = ["pass"], Diagnostic = @(null)
        ;   Verdict = ["fail"],
            term_preview(Check, Text),
            format(string(Diagnostic), 'The check ~s failed.', [Text])
        )
    ;   failed_body(Status, Verdict, Diagnostic)
    ).
expect(all(Comparison), Body, _, Verdict, @(null), Diagnostic) :-
    collect_answers(Comparison, Body, Op, Expected, Actual),
    compare_answers(Op, Expected, Actual, Verdict, Diagnostic).
expect(set(Comparison), Body, _, Verdict, @(null), Diagnostic) :-
    collect_answers(Comparison, Body, Op, Expected0, Actual0),
    sort(Expected0, Expected),
    sort(Actual0, Actual),
    compare_answers(Op, Expected, Actual, Verdict, Diagnostic).
expect(fail, Body, _, Verdict, @(null), Diagnostic) :-
    (   call(Body)
    ->  Verdict = ["fail"], Diagnostic = "Expected the body to fail."
    ;   Verdict = ["pass"], Diagnostic = @(null)
    ).
expect(throws(Pattern), Body, _, Verdict, @(null), Diagnostic) :-
    catch(( call(Body) -> Result = succeeded ; Result = failed ),
          Exception,
          Result = exception(Exception)),
    (   Result = exception(Thrown)
    ->  (   subsumes_term(Pattern, Thrown)
        ->  Verdict = ["pass"], Diagnostic = @(null)
        ;   Verdict = ["fail"],
            term_preview(Thrown, Text),
            format(string(Diagnostic), 'The body threw ~s instead of the expected exception.', [Text])
        )
    ;   Verdict = ["fail"],
        Diagnostic = "Expected the body to throw."
    ).
expect(verdict(Term), Body, Max, Verdict, Override, Diagnostic) :-
    body_status(Body, Status),
    (   Status == passed
    ->  explicit_verdict(Term, Max, Verdict, Override),
        Diagnostic = @(null)
    ;   Override = @(null),
        failed_body(Status, Verdict, Diagnostic)
    ).

failed_body(failed, ["fail"], "The test body failed.").
failed_body(nondeterministic, ["fail"], "The test body left a choice point.").

collect_answers(Comparison, Body, Op, Expected, Actual) :-
    (   compound(Comparison),
        compound_name_arguments(Comparison, Op, [Template, Expected]),
        memberchk(Op, [==, =, =@=, =:=])
    ->  must_be(list, Expected),
        findall(Template, Body, Actual)
    ;   throw(error(domain_error(grader_answer_comparison, Comparison), _))
    ).

% Compare the complete sequences with one of PlUnit's comparison operators.
% For set/1, the caller sorts and deduplicates both lists first.
compare_answers(Op, Expected, Actual, Verdict, Diagnostic) :-
    (   maplist(call(Op), Expected, Actual)
    ->  Verdict = ["pass"], Diagnostic = @(null)
    ;   Verdict = ["fail"], Diagnostic = "The student returned a different collection of answers."
    ).

explicit_verdict(Term, Max, Verdict, Feedback) :-
    (   nonvar(Term), verdict_term(Term, Max, Verdict, Feedback)
    ->  true
    ;   throw(error(domain_error(grader_verdict, Term), _))
    ).

verdict_term(pass, _, ["pass"], @(null)).
verdict_term(fail, _, ["fail"], @(null)).
verdict_term(fail(Text), _, ["fail"], Feedback) :-
    feedback_value(Text, Feedback).
verdict_term(score(Score), Max, ["score", Points], @(null)) :-
    wire_score(Score, Max, Points).
verdict_term(score(Score, Text), Max, ["score", Points], Feedback) :-
    wire_score(Score, Max, Points),
    feedback_value(Text, Feedback).

% Bound the score before converting arbitrary Prolog numbers to JSON
% doubles. The coordinator and the feedback selector round to micropoints.
wire_score(Score, Max, Points) :-
    must_be(number, Score),
    (   float(Score), float_class(Score, Class), memberchk(Class, [infinite, nan])
    ->  Points = 0
    ;   Points is float(min(max(Score, 0), Max))
    ).

fallback_feedback(default, @(null)).
fallback_feedback(feedback(Text), Feedback) :-
    (   var(Text)
    ->  Feedback = @(null)
    ;   feedback_value(Text, Feedback)
    ).

feedback_value(Text, Feedback) :-
    (   Text == none
    ->  Feedback = @(false)
    ;   must_be(string, Text), Feedback = Text
    ).
