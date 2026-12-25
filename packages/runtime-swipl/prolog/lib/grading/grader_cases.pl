:- module(dp_swipl_cases, [load_cases/1, load_files_for_cases/2, start_case/1, restore_imports/5]).

:- use_module(library(error), [must_be/2]).
:- use_module('../shared/bridge_io', [parse_message/2, term_preview/2, limit_text/3]).
:- use_module(grader, []).
:- use_module(grader_bridge, [body_status/2, drain_closes/1, flush_closes/0, start_result/1,
                              student_exception_diagnostic/2]).
:- use_module(grader_compiler, [checked_load/1]).
:- use_module(grader_verdict,
              [with_verdict_context/2, test_exit/4, feedback_value/2]).

:- multifile prolog:prolog_exception_hook/5.

load_cases(Input) :-
    parse_message(Input, Paths),
    load_files_for_cases(Paths, _).

load_files_for_cases([Script|Includes], Sources) :-
    maplist(include_source, Includes, Sources),
    checked_load((maplist(load_part, Includes),
                  load_part(Script),
                  dp_swipl_compiled_grader:runtime_imports(Expected, Imports),
                  ( Sources == Expected -> true ; domain_error(grader_includes, Sources) ),
                  maplist(call, Imports))),
    dp_swipl_compiled_grader:runtime_context(Modules),
    maplist(import_grader, Modules).

% Even an empty include must have its own source entry, in manifest order.
include_source(Path, File) :-
    system:'$qlf_sources'(Path, Sources),
    ( Sources = [source(File, _)] -> true ; domain_error(grader_qlf_sources, Sources) ).

load_part(Path) :- load_files(Path, [imports([])]).

% Assignment modules and their renamed forwarding clauses are loaded
% before imports are restored, even for dependencies later in the list.
restore_imports(Load, Module, Origin, Spec, Reexport) :-
    call(Load),
    import_selection(Origin, Spec, Selection, Strength),
    exclude(renamed_import, Selection, Plain),
    system:'$import_all2'(Plain, Module, Origin, Imported, _, Strength),
    (   Reexport == true
    ->  maplist(Module:export, Imported)
    ;   true
    ).

% Resolve wildcard imports against the saved modules' runtime exports.
% SWI's import helpers preserve weak and strong imports and operator
% selections; aliases are already supplied by compiled forwarding clauses.
import_selection(Origin, all, Selection, weak) :-
    module_property(Origin, exports(Predicates)),
    system:'$exported_ops'(Origin, Selection, Predicates).
import_selection(Origin, only(except(Excluded)), Selection, weak) :-
    !,
    import_selection(Origin, all, Exports, weak),
    system:'$import_except'(Excluded, Origin, Exports, Selection).
import_selection(Origin, only(Imports), Selection, strong) :-
    system:'$exported_ops'(Origin, Ops, []),
    system:'$expand_ops'(Imports, Ops, Selection).

renamed_import(as(_, _)).

import_grader(Module) :-
    maplist(Module:import,
            [grader:student_call/1, grader:student_call/2, grader:student_fetch/2, grader:student_fetch/3,
             grader:detach/2, grader:rethrow_student/1, grader:finish_test/1, grader:pass/0,
             grader:fail_test/0, grader:fail_test/1, grader:score/1, grader:score/2,
             grader:require/1, grader:require/2]).

start_case(Input) :-
    parse_message(Input, [Index, TextLimit]),
    must_be(nonneg, Index),
    must_be(positive_integer, TextLimit),
    (   dp_swipl_compiled_grader:runtime_case(Index, Case)
    ->  start_result(evaluate_case(Case, TextLimit))
    ;   throw(error(existence_error(grader_test, Index), _))
    ).

% Feedback fields on the wire use null for absence and false for
% suppression. The host chooses fallback by the shared score rounding rule.
evaluate_case(compiled_case(Plan, Site, Body, Expectation, Feedback), TextLimit,
              ["case", Max, Verdict, Override, Fallback, Diagnostic]) :-
    Max is float(Plan.max_score),
    fallback_feedback(Feedback, Default),
    with_verdict_context(Max,
        case_result(Site, Body, Expectation, Verdict, Explicit, Diagnostic)),
    limit_text(Explicit, TextLimit, Override),
    (   Verdict = ["grader_error", _]
    ->  Fallback = @(null)
    ;   limit_text(Default, TextLimit, Fallback)
    ).

case_result(Site, Body, Expectation, Verdict, Explicit, Diagnostic) :-
    prolog_current_frame(Frame),
    nb_setval(dp_swipl_case_catcher, Frame),
    nb_setval(dp_swipl_case_error, grader),
    catch(( expect(Expectation, Body, Verdict, Diagnostic),
            flush_closes,
            Explicit = @(null)
          ),
          Error,
          recover_case(Error, Site, Verdict, Explicit, Diagnostic)),
    nb_delete(dp_swipl_case_catcher),
    nb_delete(dp_swipl_case_error).

recover_case(Error, Site, Verdict, Explicit, Diagnostic) :-
    drain_closes(Cleanup),
    (   Cleanup = grader_error(Fault)
    ->  Explicit = @(null),
        grader_failure(Fault, Site, Verdict, Diagnostic)
    ;   test_exit(Error, EarlyVerdict, EarlyFeedback, EarlyDiagnostic)
    ->  (   Cleanup = exception(Fault)
        ->  Verdict = ["fail"], Explicit = @(null),
            student_exception_diagnostic(Fault, Diagnostic)
        ;   Verdict = EarlyVerdict, Explicit = EarlyFeedback, Diagnostic = EarlyDiagnostic
        )
    ;   case_exception(Error, Site, Verdict, Explicit, Diagnostic)
    ).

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

case_exception(Error, Site, Verdict, @(null), Diagnostic) :-
    (   nb_getval(dp_swipl_case_error, student)
    ->  Verdict = ["fail"],
        student_exception_diagnostic(Error, Diagnostic)
    ;   grader_failure(Error, Site, Verdict, Diagnostic)
    ).

grader_failure(Error, Site, ["grader_error", Detail], @(null)) :-
    term_preview(Error, Text),
    source_error(Site, Text, Detail).

source_error(source(File, Line), Text, Detail) :-
    !,
    format(string(Detail), '~w:~d: ~s', [File, Line, Text]).
source_error(_, Text, Text).

expect(true(Check), Module:Body, Verdict, Diagnostic) :-
    body_status(Module:Body, Status),
    (   Status == passed
    ->  body_status(Module:Check, CheckStatus),
        check_result(CheckStatus, Check, Verdict, Diagnostic)
    ;   failed_body(Status, Verdict, Diagnostic)
    ).
expect(all(Comparison), Body, Verdict, Diagnostic) :-
    collect_answers(Comparison, Body, Op, Expected, Actual),
    compare_answers(Op, Expected, Actual, Verdict, Diagnostic).
expect(set(Comparison), Body, Verdict, Diagnostic) :-
    collect_answers(Comparison, Body, Op, Expected0, Actual0),
    sort(Expected0, Expected),
    sort(Actual0, Actual),
    compare_answers(Op, Expected, Actual, Verdict, Diagnostic).
expect(fail, Body, Verdict, Diagnostic) :-
    (   call(Body)
    ->  Verdict = ["fail"], Diagnostic = "Expected the body to fail."
    ;   Verdict = ["pass"], Diagnostic = @(null)
    ).

failed_body(failed, ["fail"], "The test body failed.").
failed_body(nondeterministic, ["fail"], "The test body left a choice point.").

check_result(passed, _, ["pass"], @(null)).
check_result(failed, Check, ["fail"], Diagnostic) :-
    term_preview(Check, Text),
    format(string(Diagnostic), 'The check ~s failed.', [Text]).
check_result(nondeterministic, _, ["fail"], "The check left a choice point.").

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

fallback_feedback(default, @(null)).
fallback_feedback(feedback(Text), Feedback) :- feedback_value(Text, Feedback).
