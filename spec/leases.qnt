/**
 * Leases of VMs from one host process, as a job's coordinator and the host
 * process see them (see docs/formal-verification.md): the
 * coordinator (`coordinator`), an honest host (`host`) or a compromised one,
 * and the channel between them as two FIFO queues.
 *
 * One host process, of the `student` role (it may send no requests). Not
 * modelled yet: VM operations other than leasing and disposing (compile,
 * load, call, ...), grader requests, `Slot`, and the environment's ghost
 * state (see docs/formal-verification.md).
 *
 * Atomicity: each action is one macrotask of the event loop (a message
 * received, a timer, a step of the job's code) with all the microtasks it
 * queues; a promise reaction never interleaves with another macrotask.
 *
 * The properties are in `leases_props`, the instances checked in
 * `leases_instances`.
 */
module leases {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import coordinator.* from "./coordinator"
  import host.* from "./host"

  // ---------------------------------------------------------------------
  // Bounds

  /** VMs the job may lease: ids 0 .. N-1. Id N is one never asked for. */
  const N: int
  /** Messages a compromised host may have in flight at once. */
  const MAX_FORGED: int
  /** Whether the host may be honest (true), compromised (false), or either. */
  const HOSTS: Set[bool]

  pure val IDS = 0.to(N - 1)
  /** What a compromised host may send: about any VM, including one never asked for. */
  pure val FORGEABLE = anyMessage(0.to(N))

  // ---------------------------------------------------------------------
  // State

  /** Ghost state, for properties. */
  type Ghost = {
    /** The coordinator received a message that breaks the protocol. */
    breach: bool,
    /** The channel closed while a VM was there, other than by stopping the host on purpose. */
    closedUnderVms: bool,
    /** A coordinator step broke what every step keeps (`stepKeeps`). */
    brokeStep: bool,
  }

  var honest: bool
  var c: Coord
  /** The honest host; unused when compromised. */
  var h: Host
  /** A compromised host closed its end. */
  var forgerClosed: bool
  var c2h: List[C2H]
  var h2c: List[H2C]
  var ghost: Ghost

  /** Whether the host closed its end. */
  val hostClosed: bool = if (honest) h.exited else forgerClosed

  // ---------------------------------------------------------------------
  // Steps of each side

  action initWith(isHonest: bool): bool = all {
    honest' = isHonest,
    c' = newCoord(N),
    h' = newHost(N),
    forgerClosed' = false,
    c2h' = List(),
    h2c' = List(),
    ghost' = { breach: false, closedUnderVms: false, brokeStep: false },
  }

  action init = {
    nondet isHonest = HOSTS.oneOf()
    initWith(isHonest)
  }

  /**
   * Whether `m` breaks the protocol: a report about a VM never asked for, or
   * one that can't be read, a request, or a message over the bound.
   */
  pure def isBreach(c: Coord, m: H2C): bool = match m {
    | Exited(e) => e.id >= c.nextId
    | ExitedInvalid(_) => true
    | Request => true
    | Oversized => true
    | _ => false
  }

  /**
   * A coordinator step to `s`; `read` is the host's messages left to read,
   * and `breach` whether the one just read broke the protocol.
   */
  action coordinatorReads(s: CS, read: List[H2C], breach: bool): bool = {
    val closedUnder = not(c.peer.chanClosed) and s.c.peer.chanClosed and
      s.c.ending != Stopped and hasVms(c)
    all {
      c' = s.c,
      c2h' = c2h.concat(s.out),
      // The coordinator stops reading once its end closes.
      h2c' = if (s.c.peer.chanClosed) List() else read,
      ghost' = {
        breach: ghost.breach or breach,
        closedUnderVms: ghost.closedUnderVms or closedUnder,
        brokeStep: ghost.brokeStep or not(stepKeeps(c, s.c)),
      },
      h' = h,
      forgerClosed' = forgerClosed,
      honest' = honest,
    }
  }

  action coordinatorStep(s: CS): bool = coordinatorReads(s, h2c, false)

  /** A host step: it sends `out`, having read a request if `read`. */
  action hostStep(nextH: Host, out: List[H2C], read: bool, closed: bool): bool = all {
    h' = nextH,
    forgerClosed' = closed,
    // Unread once the coordinator stopped reading.
    h2c' = if (c.peer.chanClosed) List() else h2c.concat(out),
    c2h' = if (read) c2h.tail() else c2h,
    c' = c,
    ghost' = ghost,
    honest' = honest,
  }

  action honestStep(s: HS, read: bool): bool = hostStep(s.h, s.out, read, forgerClosed)

  // ---------------------------------------------------------------------
  // Coordinator: the job's code

  /** Leases a VM, until the job is released. */
  action cLease = all {
    c.nextId < N,
    c.release == NotReleased,
    coordinatorStep(leaseVm(c)),
  }

  /** A pending lease's own signal aborts. */
  action cGiveUpOf(id: int): bool = all {
    leaseOf(c, id).started,
    leaseOf(c, id).outcome == Pending,
    coordinatorStep(giveUp(c, id)),
  }

  /** The job disposes of a VM it was handed. */
  action cDisposeOf(id: int): bool = all {
    leaseOf(c, id).outcome == HandedOut,
    not(isExited(leaseOf(c, id))),
    not(leaseOf(c, id).disposing),
    coordinatorStep(disposeHandedOut(c, id)),
  }

  action cClose = all {
    not(c.closeCalled),
    coordinatorStep(closeLeases(c)),
  }

  action cReleasedOf(ok: bool): bool = all {
    c.release == Releasing,
    coordinatorStep(finishRelease(c, ok)),
  }

  // --- Coordinator: the channel and timers

  action cReceive = all {
    not(c.peer.chanClosed),
    h2c.length() > 0,
    coordinatorReads(receiveMessage(c, h2c.head()), h2c.tail(), isBreach(c, h2c.head())),
  }

  /** The host closed its end, or its process `exited`. */
  action cEofOf(exited: bool): bool = all {
    hostClosed,
    h2c.length() == 0,
    not(c.peer.chanClosed),
    coordinatorStep(channelEof(c, exited)),
  }

  action cEnd = all {
    c.peer.chanClosed,
    not(c.peer.ended),
    coordinatorStep(channelEnded(c)),
  }

  /** The pool closes, stopping the host on purpose. */
  action cStop = all {
    not(c.peer.chanClosed),
    coordinatorStep(stopHost(c)),
  }

  /** A bound runs out. Only a compromised host lets one: an honest one is timely. */
  action cKill = all {
    not(honest),
    not(c.peer.chanClosed),
    coordinatorStep(killHost(c)),
  }

  // --- Honest host

  action hReceive = all {
    honest,
    not(h.exited),
    c2h.length() > 0,
    honestStep(serve(h, c2h.head()), true),
  }

  action hCreateOf(id: int): bool = all {
    honest,
    not(h.exited),
    recOf(h, id).phase == HPending,
    recOf(h, id).vm == HNoVm,
    honestStep(createVm(h, id), false),
  }

  action hBootOkOf(id: int): bool = all {
    honest,
    not(h.exited),
    recOf(h, id).phase == HPending,
    recOf(h, id).vm == HBooting or recOf(h, id).vm == HStopping,
    honestStep(bootOk(h, id), false),
  }

  action hBootRejectOf(id: int): bool = all {
    honest,
    not(h.exited),
    recOf(h, id).phase == HPending,
    honestStep(bootReject(h, id), false),
  }

  /** A VM ends by itself. */
  action hVmEndsOf(id: int, reason: Reason): bool = all {
    honest,
    not(h.exited),
    OWN_ENDS.contains(reason),
    vmLive(recOf(h, id).vm),
    honestStep(vmExit(h, id, reason), false),
  }

  /** A disposed VM's threads stopped. */
  action hVmStoppedOf(id: int): bool = all {
    honest,
    not(h.exited),
    recOf(h, id).vm == HStopping,
    honestStep(vmExit(h, id, Disposed), false),
  }

  /** The coordinator's end closed, and all it sent was read. */
  action hEof = all {
    honest,
    not(h.exited),
    c.peer.chanClosed,
    c2h.length() == 0,
    honestStep(hostEof(h), false),
  }

  // --- Compromised host

  /** Sends anything, about any VM. */
  action xSendOf(m: H2C): bool = all {
    not(honest),
    not(forgerClosed),
    h2c.length() < MAX_FORGED,
    hostStep(h, List(m), false, false),
  }

  /** Reads a request, and ignores it. */
  action xReceive = all {
    not(honest),
    c2h.length() > 0,
    hostStep(h, List(), true, forgerClosed),
  }

  /** Closes its end, or exits. */
  action xClose = all {
    not(honest),
    not(forgerClosed),
    hostStep(h, List(), false, true),
  }

  // ---------------------------------------------------------------------

  // Each action of the step picks its own values: picking them all first
  // makes most attempts of the simulator fail. Each is a named action, so
  // that the simulator's weighted steps can list it (see spec/mbt.mjs).

  action cGiveUp = { nondet id = IDS.oneOf() cGiveUpOf(id) }
  action cDispose = { nondet id = IDS.oneOf() cDisposeOf(id) }
  action cReleased = { nondet ok = Set(true, false).oneOf() cReleasedOf(ok) }
  action cEof = { nondet exited = Set(true, false).oneOf() cEofOf(exited) }
  action hCreate = { nondet id = IDS.oneOf() hCreateOf(id) }
  action hBootOk = { nondet id = IDS.oneOf() hBootOkOf(id) }
  action hBootReject = { nondet id = IDS.oneOf() hBootRejectOf(id) }
  action hVmEnds = { nondet id = IDS.oneOf() nondet reason = OWN_ENDS.oneOf() hVmEndsOf(id, reason) }
  action hVmStopped = { nondet id = IDS.oneOf() hVmStoppedOf(id) }
  action xSend = { nondet m = FORGEABLE.oneOf() xSendOf(m) }

  action step = any {
    cLease,
    cGiveUp,
    cDispose,
    cClose,
    cReleased,
    cReceive,
    cEof,
    cEnd,
    cStop,
    cKill,
    hReceive,
    hCreate,
    hBootOk,
    hBootReject,
    hVmEnds,
    hVmStopped,
    hEof,
    xSend,
    xReceive,
    xClose,
  }
}
