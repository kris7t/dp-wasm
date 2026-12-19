:- use_module(library(filesex), [delete_directory_and_contents/1]).
:- use_module(library(plunit)).
:- use_module(library(process), [process_create/3, process_wait/2]).
:- use_module('../lib/grader_compiler').

:- begin_tests(grader_compiler).

test(prepared_cases_run_in_a_fresh_process,
     [setup(make_fixture(Dir)), cleanup(remove_fixture(Dir))]) :-
    write_file(Dir, reference, "
        :- module(fib_reference, [expected/2, register_extra/1]).
        :- use_module(library(grader)).

        expected(0, 0).
        expected(1, 1).
        expected(5, 5).

        extra_input(N) :- member(N, [1, 5]).

        register_extra(Runtime) :-
            register_test(extra(N),
                          [forall(extra_input(N)), prepare(expected(N, Expected)),
                           max_score(2)],
                          Runtime:( runtime_helper:actual(N, Expected),
                                    grader:score(1, \"Found the expected value.\")
                                  )).
    ", Reference),
    write_file(Dir, helper, "
        :- module(runtime_helper, [actual/2]).
        actual(0, 0).
        actual(1, 1).
        actual(5, 5).
    ", Helper),
    write_file(Dir, script, "
        :- module(fib_grader, [runtime_answer/2, build_tests/0]).
        :- use_module(library(grader)).
        :- use_module('./helper.pl', [actual/2]).
        :- initialization(fib_reference:expected(0, 0), now).
        :- meta_predicate twice(0).
        :- dynamic seen/1.
        :- table runtime_answer/2.

        runtime_answer(N, Actual) :- actual(N, Actual).
        twice(Goal) :- call(Goal), call(Goal).

        test(fib(N), [forall(member(N, [0, 1, 5])),
                      prepare(fib_reference:expected(N, Expected)),
                      true(Actual == Expected),
                      max_score(2), required(1), timeout(\"500ms\"),
                      grader_timeout(1000)]) :-
            runtime_answer(N, Actual).

        test(no_cases, [forall(fail)]) :- throw(unexpected).

        test(short_form) :-
            twice(actual(0, 0)), assertz(seen(mark)), retract(seen(mark)).

        build_tests :- fib_reference:register_extra(fib_grader).
    ", Script),
    compile_tests(Script, [Reference], [Helper], Plan, Cases),
    findall(Name, (member(Test, Plan), get_dict(name, Test, Name)), Names),
    assertion(Names == ["fib(0)", "fib(1)", "fib(5)", "short_form", "extra(1)", "extra(5)"]),
    Plan = [First | _],
    assertion(First == test{max_score:2, name:"fib(0)", required:1, timeout:"500ms",
                            grader_timeout:1000}),
    assertion(length(Cases, 6)),
    directory_file_path(Dir, 'compiled.pl', Generated),
    directory_file_path(Dir, 'helper.qlf', Module),
    dp_swipl_io:format_message([Script, [Reference], [Helper], Generated, [Module]], Request),
    compile_build(Request, Response),
    assertion(sub_string(Response, 0, _, _, "[\"ok\"")),
    directory_file_path(Dir, 'compiled.qlf', Artifact),
    maplist(delete_file, [Reference, Helper, Script, Generated]),
    source_file(dp_prolog_grader_compiler:compile_tests(_, _, _, _, _), Compiler),
    file_directory_name(Compiler, Library),
    directory_file_path(Library, 'grader_cases.pl', Runner),
    current_prolog_flag(executable, Swipl),
    process_create(Swipl,
                   ['-q', '-f', none, '-s', Runner, '-g',
                    "current_prolog_flag(argv, Paths),
                     dp_swipl_cases:load_files_for_cases(Paths, _),
                     \\+ current_module(fib_reference),
                     \\+ current_predicate(fib_grader:build_tests/0),
                     \\+ current_predicate(fib_grader:'$dp_test_declaration'/4),
                     predicate_property(fib_grader:runtime_answer(_, _), tabled),
                     predicate_property(fib_grader:twice(_), meta_predicate(twice(0))),
                     predicate_property(fib_grader:seen(_), dynamic),
                     module_property(fib_grader, exports([runtime_answer/2])),
                     source_file(fib_grader:runtime_answer(_, _), RuntimeSource),
                     file_base_name(RuntimeSource, 'script.pl'),
                     findall(Case, dp_swipl_compiled_grader:runtime_case(_, Case), Cases),
                     length(Cases, 6),
                     forall(member(compiled_case(_, _, Context:_, _, _), Cases), Context == fib_grader),
                     forall(between(0, 5, Index),
                            ( dp_swipl_io:format_message([Index, 10000], Input),
                              dp_swipl_cases:start_case(Input),
                              dp_swipl_grader:first(Output),
                              dp_swipl_io:parse_message(Output, [\"done\", [\"case\", _, Verdict, Override, _, _]]),
                              ( Index < 4 -> Verdict == [\"pass\"], Override == @(null)
                              ; Verdict = [\"score\", Points], Points =:= 1,
                                Override == \"Found the expected value.\"
                              ),
                              dp_swipl_grader:stop
                            ))",
                    '-t', halt, '--', Artifact, Module],
                   [process(Pid)]),
    process_wait(Pid, Status),
    assertion(Status == exit(0)).

test(hook_only_grader, [setup(make_fixture(Dir)), cleanup(remove_fixture(Dir))]) :-
    write_file(Dir, script, "
        :- use_module(library(grader)).
        build_tests :-
            register_test(\"manual\", [true(X == 'jelölő 🌻'),
                                      prepare((Mark = 'jelölő 🌻', Feedback = \"Explanation\")),
                                      feedback(Feedback)], X = Mark).
    ", Script),
    compile_tests(Script, [], [], [test{max_score:1, name:"manual"}], [Case]),
    Case = compiled_case(_, _, Module:Body, true(Check), feedback(Feedback)),
    assertion(Feedback == "Explanation"),
    call(Module:Body),
    assertion(Module:Check).

test(feedback_must_be_prepared,
     [throws(error(grader_build(source('script.pl', _),
                               error(grader_case(k, error(instantiation_error, _)), _)), _))]) :-
    compile_script("test(k, [feedback(F)]) :- F = \"Runtime feedback\".").

test(feedback_must_be_text,
     [throws(error(grader_build(source('script.pl', _),
                               error(grader_case(k, error(type_error(string, 1), _)), _)), _))]) :-
    compile_script("test(k, [feedback(1)]) :- true.").

test(nondeterministic_preparation,
     [throws(error(grader_build(source('script.pl', _),
                               error(grader_case(k(1), error(grader_prepare(nondeterministic), _)),
                                     _)), _))]) :-
    compile_script("test(k(1), [prepare(member(_, [1, 2]))]) :- true.").

test(failing_preparation,
     [throws(error(grader_build(_, error(grader_case(k, error(grader_prepare(failed), _)), _)),
                   _))]) :-
    compile_script("test(k, [prepare(fail)]) :- true.").

test(repeated_generated_names,
     [setup(make_fixture(Dir)), cleanup(remove_fixture(Dir))]) :-
    write_file(Dir, script, "
        test(k(N), [forall(member(N, [1, 1]))]) :- true.
        test(\"Human-readable name\", [forall(member(N, [1, 2])), true(N > 0)]) :- true.
    ", Script),
    compile_tests(Script, [], [], Plan, Cases),
    findall(Name, (member(Test, Plan), get_dict(name, Test, Name)), Names),
    assertion(Names == ["k(1)", "k(1)", "Human-readable name", "Human-readable name"]),
    assertion(length(Cases, 4)).

test(source_error,
     [throws(error(grader_source(error(syntax_error(_), _)), _))]) :-
    compile_script("test(broken, []) :- .\ntest(ok, []) :- true.").

test(failing_build_hook,
     [throws(error(grader_build(build_tests('script.pl'), error(grader_build_hook(failed), _)),
                   _))]) :-
    compile_script("
        :- use_module(library(grader)).
        build_tests :- register_test(manual, [], true), fail.
    ").

test(rejects_extra_sources_in_grader_qlf,
     [setup(make_fixture(Dir)), cleanup(remove_fixture(Dir)),
      throws(error(domain_error(grader_qlf_sources, _), _))]) :-
    write_file(Dir, compile_only, "build_only(ok).", _),
    write_file(Dir, compiled, "
        :- module(qlf_fixture, [answer/1]).
        :- [compile_only].
        answer(42).
    ", Source),
    qcompile(Source, [imports([])]),
    directory_file_path(Dir, 'compiled.qlf', Qlf),
    verify_grader_qlf(Qlf, Source).

:- end_tests(grader_compiler).

make_fixture(Dir) :-
    tmp_file(dp_prolog_grader, Dir),
    make_directory(Dir).

remove_fixture(Dir) :-
    forall((source_file(File), file_directory_name(File, Dir)), unload_file(File)),
    delete_directory_and_contents(Dir).

write_file(Dir, Name, Text, File) :-
    file_name_extension(Name, pl, Base),
    directory_file_path(Dir, Base, File),
    setup_call_cleanup(open(File, write, Stream), write(Stream, Text), close(Stream)).

compile_script(Text) :-
    setup_call_cleanup(
        make_fixture(Dir),
        ( write_file(Dir, script, Text, Script),
          compile_tests(Script, [], [], _, _)
        ),
        remove_fixture(Dir)).
