/**
 * A stand-in for `HostSession`'s contract on its port to the host (see
 * spec/system.json): an outside contract, indexed by lease, until the
 * session's own contract replaces it. It asks for each VM once, disposes of
 * each VM asked for once, and may end its stream at any time; it ignores
 * what the host sends.
 */
module coordinator_stand_in {
  import wire.* from "./wire"

  type AskedVm = { asked: bool, disposed: bool }

  pure val askedVmInit: AskedVm = { asked: false, disposed: false }

  pure val ALL_ASKED_VMS: Set[AskedVm] = tuples(Set(false, true), Set(false, true)).map(((a, d)) => { asked: a, disposed: d })

  pure def mayAsk(closed: bool, v: AskedVm, m: ToHostP): bool =
    not(closed) and match m {
      | VmLease => not(v.asked)
      | VmDispose => v.asked and not(v.disposed)
      | CoordinatorEnd => false
    }

  pure def askedOf(v: AskedVm, m: ToHostP): AskedVm = match m {
    | VmLease => { ...v, asked: true }
    | VmDispose => { ...v, disposed: true }
    | CoordinatorEnd => v
  }

  pure def mayClose(closed: bool, m: ToHostP): bool = m == CoordinatorEnd and not(closed)
}
