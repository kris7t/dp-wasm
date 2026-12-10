/**
 * The channel to a host, with contracts at both ends (see "Verifying the
 * system by parts" in docs/formal-verification.md): the honest host's
 * contract (`honest_host`) as a generator, and the coordinator's requests
 * as a stand-in for `HostSession`'s contract on this port, which step 2.2
 * of the plan writes.
 *
 * - A: the host's assumption (`to_host`) holds of every request it reads
 *   (`assumptionHolds`).
 * - S: what the coordinator reads breaks no rule of the protocol
 *   (`noBreach`); it reads a VM's exit before its disposal is confirmed
 *   (`exitFirst`); each lease is answered, unless the coordinator closed
 *   (`leasesAnswered`), under the contracts' progress and the channel's.
 * - V: no dead ends, and witnesses, each to be violated.
 *
 * One step is one party's, and each contract sends one message per step.
 */
module host_port {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import to_host.* from "./to_host"
  import honest_host.* from "./honest_host"

  const N: int

  pure val IDS = 0.to(N - 1)

  /** What the coordinator read: per VM, what it was answered. */
  type Read = { answered: Set[int], granted: Set[int], exited: Set[int], confirmed: Set[int] }

  /** The coordinator: the requests it sent, and the answers it read. */
  var sentReqs: ToHost
  var read: Read
  var c2h: List[C2H]
  var h2c: List[H2C]
  /** The host, as its contract allows. */
  var host: HonestHost
  /** The host's assumption, as a monitor of the requests it reads. */
  var assumed: ToHost
  /** Ghost: a request read broke the assumption; a message read broke the protocol, or came out of order. */
  var broke: { assumption: bool, protocol: bool, order: bool }

  val vars = (sentReqs, read, c2h, h2c, host, assumed, broke)

  action init = all {
    sentReqs' = toHostInit,
    read' = { answered: Set(), granted: Set(), exited: Set(), confirmed: Set() },
    c2h' = List(),
    h2c' = List(),
    host' = honestHostInit(N),
    assumed' = toHostInit,
    broke' = { assumption: false, protocol: false, order: false },
  }

  // ---------------------------------------------------------------------
  // The coordinator (stand-in for `HostSession`'s contract on this port)

  /** The requests it may send: the next lease, and a disposal of each VM leased, once. */
  pure def coordinatorRequests(t: ToHost): Set[C2H] =
    if (t.closed) Set()
    else {
      val leases = if (t.leased < N) Set(Lease(t.leased)) else Set()
      leases.union(0.to(t.leased - 1).exclude(t.disposed).map(id => Dispose(id)))
    }

  action cRequest = {
    nondet m = coordinatorRequests(sentReqs).oneOf()
    all {
      sentReqs' = requested(sentReqs, m),
      c2h' = c2h.append(m),
      read' = read,
      h2c' = h2c,
      host' = host,
      assumed' = assumed,
      broke' = broke,
    }
  }

  action cClose = all {
    not(sentReqs.closed),
    sentReqs' = { ...sentReqs, closed: true },
    read' = read,
    c2h' = c2h,
    h2c' = h2c,
    host' = host,
    assumed' = assumed,
    broke' = broke,
  }

  /** Whether reading `m` breaks the protocol: anything but an answer to a request, or the exit of a VM leased. */
  pure def breaks(t: ToHost, r: Read, m: H2C): bool = match m {
    | LeaseOk(id) => id >= t.leased or r.answered.contains(id)
    | LeaseErr(id) => id >= t.leased or r.answered.contains(id)
    | Exited(e) => e.id >= t.leased or r.exited.contains(e.id) or not(OWN_ENDS.union(Set(Disposed)).contains(e.reason))
    | DisposeOk(id) => not(t.disposed.contains(id)) or r.confirmed.contains(id)
    | _ => true
  }

  /** Whether reading `m` confirms a disposal of a VM handed out before its exit was read. */
  pure def outOfOrder(r: Read, m: H2C): bool = match m {
    | DisposeOk(id) => r.granted.contains(id) and not(r.exited.contains(id))
    | _ => false
  }

  pure def readMsg(r: Read, m: H2C): Read = match m {
    | LeaseOk(id) => { ...r, answered: r.answered.union(Set(id)), granted: r.granted.union(Set(id)) }
    | LeaseErr(id) => { ...r, answered: r.answered.union(Set(id)) }
    | Exited(e) => { ...r, exited: r.exited.union(Set(e.id)) }
    | DisposeOk(id) => { ...r, confirmed: r.confirmed.union(Set(id)) }
    | _ => r
  }

  /** The coordinator reads a message; it stops reading once it closed. */
  action cRead = all {
    not(sentReqs.closed),
    h2c.length() > 0,
    val m = h2c.head()
    all {
      read' = readMsg(read, m),
      h2c' = h2c.tail(),
      broke' = { ...broke, protocol: broke.protocol or breaks(sentReqs, read, m), order: broke.order or outOfOrder(read, m) },
      sentReqs' = sentReqs,
      c2h' = c2h,
      host' = host,
      assumed' = assumed,
    },
  }

  // ---------------------------------------------------------------------
  // The host's contract, as a generator

  action hRead = all {
    not(host.closed),
    c2h.length() > 0,
    val m = c2h.head()
    all {
      host' = hhReceived(host, m),
      assumed' = requested(assumed, m),
      broke' = { ...broke, assumption: broke.assumption or not(mayRequest(assumed, N, m)) },
      c2h' = c2h.tail(),
      sentReqs' = sentReqs,
      read' = read,
      h2c' = h2c,
    },
  }

  action hReadClose = all {
    not(host.closed),
    sentReqs.closed,
    c2h.length() == 0,
    host' = hhClosed(host),
    sentReqs' = sentReqs,
    read' = read,
    c2h' = c2h,
    h2c' = h2c,
    assumed' = assumed,
    broke' = broke,
  }

  action hSendOf(m: H2C): bool = all {
    maySend(host, m),
    host' = sent(host, m),
    h2c' = h2c.append(m),
    sentReqs' = sentReqs,
    read' = read,
    c2h' = c2h,
    assumed' = assumed,
    broke' = broke,
  }

  action hSend = { nondet m = sendable(host, IDS).oneOf() hSendOf(m) }

  /** The contract's fair steps: the next answer to a lease, or to a disposal. */
  action hAnswerLeaseOf(id: int): bool = all { leasePending(host, id), nondet m = leaseAnswers(host, id).oneOf() hSendOf(m) }
  action hAnswerDisposalOf(id: int): bool = all { disposalPending(host, id), nondet m = disposalAnswers(host, id).oneOf() hSendOf(m) }

  /** Both ends closed, and the host read the close: nothing more happens. */
  action finished = all {
    sentReqs.closed,
    host.closed,
    sentReqs' = sentReqs,
    read' = read,
    c2h' = c2h,
    h2c' = h2c,
    host' = host,
    assumed' = assumed,
    broke' = broke,
  }

  action step = any { cRequest, cClose, cRead, hRead, hReadClose, hSend, finished }

  // ---------------------------------------------------------------------
  // A and S: invariants

  val assumptionHolds: bool = not(broke.assumption)
  val noBreach: bool = not(broke.protocol)
  val exitFirst: bool = not(broke.order)
  val obligations: bool = assumptionHolds and noBreach and exitFirst

  // ---------------------------------------------------------------------
  // S: progress, under the host contract's progress and the channel's (it
  // delivers, and the coordinator reads); nothing of the coordinator.

  temporal fair = and {
    weakFair(hRead, vars),
    weakFair(hReadClose, vars),
    weakFair(cRead, vars),
    IDS.forall(id => weakFair(hAnswerLeaseOf(id), vars)),
    IDS.forall(id => weakFair(hAnswerDisposalOf(id), vars)),
  }

  temporal leasesAnswered = fair implies IDS.forall(id =>
    (id < sentReqs.leased).leadsTo(read.answered.contains(id) or sentReqs.closed))

  // ---------------------------------------------------------------------
  // V

  temporal noDeadEnd = always(enabled(step))

  val noDisposalRead: bool = read.confirmed == Set()
  val noExitRead: bool = read.exited == Set()
}

module host_port_2 {
  import host_port(N = 2).* from "./host_port"
}
