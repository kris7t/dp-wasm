:- module(property, [trial/1]).

:- use_module(library(random)).

% PlUnit includes the bound forall generator in each failure report. The
% runner sets the dp_prolog_seed flag to replay one trial.
trial(Seed) :-
    (   current_prolog_flag(dp_prolog_seed, Seed)
    ->  true
    ;   between(1, 100, _),
        random_between(1, 2147483647, Seed)
    ),
    set_random(seed(Seed)).
