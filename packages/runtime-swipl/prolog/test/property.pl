:- module(property, [trial/1]).

:- use_module(library(random)).

% PlUnit includes the bound forall generator in each failure report.
trial(Seed) :-
    (   getenv('DP_PROLOG_SEED', Text)
    ->  ( atom_number(Text, Seed), integer(Seed) -> true
        ; domain_error(integer_seed, Text)
        )
    ;   between(1, 100, _),
        random_between(1, 2147483647, Seed)
    ),
    set_random(seed(Seed)).
