:- module(dp_swipl_io, [read_message/2, write_message/2]).

:- use_module(library(json), [json_read/3, json_write/3]).

% The Wasm host validates the JSON message shape before giving it to these
% predicates. In particular, it passes arrays only, so the JSON parser
% never interns student-supplied object keys in the grader.
read_message(File, Message) :-
    setup_call_cleanup(
        open(File, read, Stream, [encoding(utf8)]),
        json_read(Stream, Message, [value_string_as(string)]),
        close(Stream)).

write_message(File, Message) :-
    setup_call_cleanup(
        open(File, write, Stream, [encoding(utf8)]),
        json_write(Stream, Message, [width(0)]),
        close(Stream)).
