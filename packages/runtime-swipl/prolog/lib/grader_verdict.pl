:- module(dp_swipl_verdict,
          [ finish_test/1, pass/0, fail_test/0, fail_test/1,
            score/1, score/2, require/1, require/2,
            with_verdict_context/2, test_exit/4, explicit_verdict/4,
            feedback_value/2, action_verdict/2, with_diagnostic/2 ]).

:- use_module(library(error), [must_be/2]).
:- use_module(bridge_io, [term_preview/2]).

:- meta_predicate require(0), require(0, :), with_verdict_context(+, 0),
                  with_diagnostic(+, 0).

pass :- finish_test(pass).
fail_test :- finish_test(fail).
fail_test(Text) :- finish_test(fail(Text)).
score(Points) :- finish_test(score(Points)).
score(Points, Text) :- finish_test(score(Points, Text)).

require(Goal) :-
    require(Goal, fail).

require(Goal, QualifiedAction) :-
    (   call(Goal)
    *-> true
    ;   strip_module(Goal, _, Check),
        term_preview(Check, Text),
        format(string(Diagnostic), 'The check ~s failed.', [Text]),
        with_diagnostic(Diagnostic,
            (   action_verdict(QualifiedAction, Verdict)
            ->  finish_test(Verdict)
            ;   call(QualifiedAction)
            ))
    ).

action_verdict(QualifiedAction, Verdict) :-
    strip_module(QualifiedAction, _, Action),
    (   string(Action)
    ->  Verdict = fail(Action)
    ;   callable(Action),
        functor(Action, Name, Arity),
        memberchk(Name/Arity, [pass/0, fail/0, fail/1, score/1, score/2]),
        Verdict = Action
    ).

% Restore the enclosing diagnostic on each successful answer. Backtracking
% into the action undoes that restoration, and unwinding the entire action
% (on failure or exception) undoes the installation as well.
with_diagnostic(Diagnostic, Goal) :-
    current_diagnostic(Previous),
    b_setval(dp_swipl_diagnostic, Diagnostic),
    call(Goal),
    b_setval(dp_swipl_diagnostic, Previous).

current_diagnostic(Diagnostic) :-
    (   nb_current(dp_swipl_diagnostic, Diagnostic)
    ->  true
    ;   Diagnostic = @(null)
    ).

finish_test(Term) :-
    (   nb_current(dp_swipl_verdict_context, context(Token, Max))
    ->  explicit_verdict(Term, Max, Verdict, Feedback),
        (   Feedback == @(null), Verdict \== ["pass"]
        ->  current_diagnostic(Diagnostic)
        ;   Diagnostic = @(null)
        ),
        throw('$dp_swipl_finished'(Token, Verdict, Feedback, Diagnostic))
    ;   throw(error(permission_error(finish, test, Term), _))
    ).

with_verdict_context(Max, Goal) :-
    setup_call_cleanup(
        ( recorda(dp_swipl_verdict, true, Token),
          nb_setval(dp_swipl_verdict_context, context(Token, Max))
        ),
        Goal,
        ( nb_delete(dp_swipl_verdict_context), erase(Token) )).

% The exception carries an opaque database reference created in this
% grader engine. The student term codec cannot transfer such references.
test_exit(Error, Verdict, Feedback, Diagnostic) :-
    nonvar(Error),
    Error = '$dp_swipl_finished'(Token, Verdict, Feedback, Diagnostic),
    nb_current(dp_swipl_verdict_context, context(Current, _)),
    Token == Current.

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

feedback_value(Text, Feedback) :-
    (   Text == none
    ->  Feedback = @(false)
    ;   must_be(string, Text), Feedback = Text
    ).
