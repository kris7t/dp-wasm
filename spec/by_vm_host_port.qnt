/** The channel's properties (`port_observer`) in the `by_vm` abstraction: of one VM, and of what is to every VM. */
module by_vm_host_port {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import by_vm_messages.* from "./by_vm_messages"

  type ByVmHostPortState = {
    leased: bool,
    disposed: bool,
    answered: bool,
    granted: bool,
    exited: bool,
    confirmed: bool,
    breached: bool,
    breachedGlobally: bool,
    outOfOrder: bool,
    closed: bool,
  }

  pure val init: ByVmHostPortState = {
    leased: false,
    disposed: false,
    answered: false,
    granted: false,
    exited: false,
    confirmed: false,
    breached: false,
    breachedGlobally: false,
    outOfOrder: false,
    closed: false,
  }

  pure def sent_c2h(o: ByVmHostPortState, m: LeaseRequest): ByVmHostPortState = match m {
    | ALease => { ...o, leased: true }
    | ADispose => { ...o, disposed: true }
    | AEnd => { ...o, closed: true }
    | AInvalid => o
  }

  pure def breaks(o: ByVmHostPortState, m: FromHostP): bool = match m {
    | VmLeaseOk => not(o.leased) or o.answered
    | VmLeaseErr => not(o.leased) or o.answered
    | VmExited(r) => not(o.leased) or o.exited or not(OWN_ENDS.union(Set(Disposed)).contains(r))
    | VmDisposeOk => not(o.disposed) or o.confirmed
    | _ => true
  }

  /** What is about no VM breaks the protocol, but the end of the stream. */
  pure def read_h2c(o: ByVmHostPortState, m: FromHostP): ByVmHostPortState = match m {
    | HostGarbage => { ...o, breachedGlobally: true }
    | HostRequest => { ...o, breachedGlobally: true }
    | HostOversized => { ...o, breachedGlobally: true }
    | HostEnd => o
    | _ => {
      val o1 = { ...o, breached: o.breached or breaks(o, m), outOfOrder: o.outOfOrder or (m == VmDisposeOk and o.granted and not(o.exited)) }
      match m {
        | VmLeaseOk => { ...o1, answered: true, granted: true }
        | VmLeaseErr => { ...o1, answered: true }
        | VmExited(_) => { ...o1, exited: true }
        | VmDisposeOk => { ...o1, confirmed: true }
        | _ => o1
      }
    }
  }

  pure def noBreach(o: ByVmHostPortState): bool = not(o.breachedGlobally) and not(o.breached)

  pure def exitFirst(o: ByVmHostPortState): bool = not(o.outOfOrder)

  pure def unanswered(o: ByVmHostPortState): bool = o.leased and not(o.answered) and not(o.closed)

  // Witnesses: each must be violated.

  pure def noDisposalRead(o: ByVmHostPortState): bool = not(o.confirmed)

  pure def noExitRead(o: ByVmHostPortState): bool = not(o.exited)
}
