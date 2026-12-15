:- module(dp_swipl_handles,
          [ start_handles/1, handle_group/3, new_group/3,
            merge_groups/4, make_handle/3, detach/2,
            save_snapshot/2, load_snapshot/2, clear_snapshots/0 ]).

:- thread_local snapshot/2.

start_handles(Session) :-
    nb_setval(dp_swipl_handle_session, Session).

% Handle copies made by findall/3 carry their own copy of this cell.
new_group(Snapshot, Width, Cell) :-
    nb_getval(dp_swipl_handle_session, Session),
    put_attr(Cell, dp_swipl_handles, root(Session, Snapshot, Width)).

make_handle(Cell, Slot, '$dp_handle'(Cell, Slot)).

handle_group(Handle, Slot, Group) :-
    (   nonvar(Handle),
        Handle = '$dp_handle'(Cell, Original),
        var(Cell), integer(Original), Original >= 0,
        resolve_group(Cell, Original, Slot, Group)
    ->  true
    ;   throw(error(domain_error(student_handle, Handle), _))
    ).

resolve_group(Cell, Original, Slot, Group) :-
    get_attr(Cell, dp_swipl_handles, State),
    (   State = root(Session, Snapshot, Width)
    ->  nb_current(dp_swipl_handle_session, Session),
        Original < Width,
        Group = group(Cell, Snapshot, Width),
        Slot = Original
    ;   State = parent(Parent, Offset),
        ParentSlot is Original + Offset,
        resolve_group(Parent, ParentSlot, Slot, Group)
    ).

detach(Handle, Copy) :-
    handle_group(Handle, Slot, group(_, Snapshot, Width)),
    new_group(Snapshot, Width, Cell),
    make_handle(Cell, Slot, Copy).

% Keep the root cell on the common path of updating just one group.
merge_groups([group(Cell, _, _)], Snapshot, Width, Cell) :-
    !,
    new_group(Snapshot, Width, Cell).
merge_groups(Groups, Snapshot, Width, Cell) :-
    new_group(Snapshot, Width, Cell),
    redirect_groups(Groups, Cell, 0).

redirect_groups([], _, _).
redirect_groups([group(Cell, _, Width)|Groups], Parent, Offset) :-
    put_attr(Cell, dp_swipl_handles, parent(Parent, Offset)),
    Next is Offset + Width,
    redirect_groups(Groups, Parent, Next).

attr_unify_hook(_, _) :-
    throw(error(permission_error(unify, student_handle, cell), _)).

save_snapshot([], @(null)) :- !.
save_snapshot(Roots, Id) :-
    flag(dp_swipl_snapshot, Id, Id+1),
    recorda(dp_swipl_snapshot, Roots, Ref),
    assertz(snapshot(Id, Ref)).

load_snapshot(Id, Roots) :-
    snapshot(Id, Ref),
    recorded(dp_swipl_snapshot, Roots, Ref).

clear_snapshots :-
    forall(retract(snapshot(_, Ref)), erase(Ref)).
