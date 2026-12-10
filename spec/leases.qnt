/**
 * Leases of VMs from one host process, as a job's coordinator and the host
 * process see them (see docs/formal-verification.md): the coordinator's
 * cores (`job_vms`, `host_session`) and the mailbox between them, an honest
 * host (`host`) or a compromised one, and the channel between them as two
 * FIFO queues.
 *
 * One host process, of the `student` role (it may send no requests). Not
 * modelled yet: VM operations other than leasing and disposing (compile,
 * load, call, ...), grader requests, `Slot`, and the environment's ghost
 * state (see docs/formal-verification.md).
 *
 * Atomicity: each coordinator action is an outside event posted to its
 * mailbox (packages/core/src/mailbox.ts), with every message it causes,
 * processed in order (`drain`); a host action is one macrotask of the
 * host.
 *
 * The properties are in `leases_props`, the instances checked in
 * `leases_instances`.
 */
module leases {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import job_vms.* from "./job_vms"
  import host_session.* from "./host_session"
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
  /** More messages than one outside event causes (`overflowed` checks it). */
  pure val MAX_MESSAGES = 12 * (N + 1)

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
    /** Leases whose own signal aborted (job deadline, test closed). */
    givenUp: Set[int],
    /** A step left messages in the mailbox: `MAX_MESSAGES` is too small. */
    overflowed: bool,
  }

  var honest: bool
  var job: Job
  var session: Session
  /** The coordinator's end of the channel is closed: nothing more is sent or received. */
  var chanClosed: bool
  /** The honest host; unused when compromised. */
  var h: Host
  /** A compromised host closed its end. */
  var forgerClosed: bool
  var c2h: List[C2H]
  var h2c: List[H2C]
  var ghost: Ghost

  /** Whether the host closed its end. */
  val hostClosed: bool = if (honest) h.exited else forgerClosed

  /** Whether the job's host started: there is a channel to it, and its session. */
  val hostUp: bool = job.host == HostStarted

  // ---------------------------------------------------------------------
  // The coordinator's mailbox

  /** The coordinator's cores, the mailbox, and what the session sends and closes. */
  type Sys = { j: Job, s: Session, chanClosed: bool, sent: List[C2H], q: List[Msg] }

  /** Processes the first message in the mailbox. */
  pure def deliver(x: Sys): Sys = {
    val rest = x.q.tail()
    match x.q.head() {
      | ToJob(m) =>
        val r = jobReceive({ j: x.j, posts: List() }, m)
        { ...x, j: r.j, q: rest.concat(r.posts) }
      | ToSession(m) =>
        val r = sessionReceive({ s: x.s, posts: List(), sent: List(), chanClosed: x.chanClosed }, m)
        { ...x, s: r.s, chanClosed: r.chanClosed, sent: x.sent.concat(r.sent), q: rest.concat(r.posts) }
    }
  }

  /** Posts `m`, and processes the mailbox to the end (`Mailbox.post`). */
  pure def postAll(x: Sys, m: Msg): Sys =
    range(0, MAX_MESSAGES).foldl({ ...x, q: x.q.append(m) }, (y, _) => if (y.q.length() > 0) deliver(y) else y)

  val sys: Sys = { j: job, s: session, chanClosed: chanClosed, sent: List(), q: List() }

  // ---------------------------------------------------------------------
  // Steps of each side

  action initWith(isHonest: bool): bool = all {
    honest' = isHonest,
    job' = newJob(N),
    session' = newSession(N),
    chanClosed' = false,
    h' = newHost(N),
    forgerClosed' = false,
    c2h' = List(),
    h2c' = List(),
    ghost' = { breach: false, closedUnderVms: false, brokeStep: false, givenUp: Set(), overflowed: false },
  }

  action init = {
    nondet isHonest = HOSTS.oneOf()
    initWith(isHonest)
  }

  /**
   * Whether `m` breaks the protocol: a report about a VM never asked for, or
   * one that can't be read, a request, or a message over the bound.
   */
  pure def isBreach(x: Session, m: H2C): bool = match m {
    | Exited(e) => e.id >= x.nextId
    | ExitedInvalid(_) => true
    | Request => true
    | Oversized => true
    | _ => false
  }

  /** What every coordinator step keeps, from `before` to `after` (see `stepsKept`). */
  pure def stepKeeps(before: Sys, after: Sys, givenUp: Set[int]): bool = and {
    // No VM handed out once its lease was given up, or the job stopped.
    IDS.forall(id =>
      (leaseOf(after.j, id).outcome == HandedOut and leaseOf(before.j, id).outcome != HandedOut) implies
        not(givenUp.contains(id) or before.j.stopped)),
    // No host starts, and none hears of a new lease, once the job stopped.
    (before.j.stopped and before.j.host == NoHost) implies after.j.host == NoHost,
    before.j.stopped implies IDS.forall(id => id >= before.j.nextLease implies not(leaseOf(after.j, id).requested)),
    // The first recorded ending stands.
    before.s.ending != NoEnding implies after.s.ending == before.s.ending,
    // A VM's end, and a lease's outcome, are decided once.
    IDS.forall(id => {
      val b = leaseOf(before.j, id)
      val a = leaseOf(after.j, id)
      (b.exit != NoExit implies a.exit == b.exit) and (b.outcome != Pending implies a.outcome == b.outcome)
    }),
  }

  /**
   * A coordinator step to `x`; `read` is the host's messages left to read,
   * and `breach` whether the one just read broke the protocol.
   */
  action coordinatorReads(x: Sys, read: List[H2C], breach: bool, gaveUp: Set[int]): bool = {
    val closedUnder = not(chanClosed) and x.chanClosed and x.s.ending != Stopped and hasVms(job)
    all {
      job' = x.j,
      session' = x.s,
      chanClosed' = x.chanClosed,
      c2h' = c2h.concat(x.sent),
      // The coordinator stops reading once its end closes.
      h2c' = if (x.chanClosed) List() else read,
      ghost' = {
        breach: ghost.breach or breach,
        closedUnderVms: ghost.closedUnderVms or closedUnder,
        brokeStep: ghost.brokeStep or not(stepKeeps(sys, x, ghost.givenUp)),
        givenUp: ghost.givenUp.union(gaveUp),
        overflowed: ghost.overflowed or x.q.length() > 0,
      },
      h' = h,
      forgerClosed' = forgerClosed,
      honest' = honest,
    }
  }

  action coordinatorStep(x: Sys): bool = coordinatorReads(x, h2c, false, Set())

  /** A host step: it sends `out`, having read a request if `read`. */
  action hostStep(nextH: Host, out: List[H2C], read: bool, closed: bool): bool = all {
    h' = nextH,
    forgerClosed' = closed,
    // Unread once the coordinator stopped reading.
    h2c' = if (chanClosed) List() else h2c.concat(out),
    c2h' = if (read) c2h.tail() else c2h,
    job' = job,
    session' = session,
    chanClosed' = chanClosed,
    ghost' = ghost,
    honest' = honest,
  }

  action honestStep(hs: HS, read: bool): bool = hostStep(hs.h, hs.out, read, forgerClosed)

  // ---------------------------------------------------------------------
  // Coordinator: the job's code

  /**
   * Leases a VM, until the job's VMs are closed (`Leases` refuses later ones
   * itself), also once the job stopped otherwise: the job's code learns of
   * that only later.
   */
  action cLease = all {
    job.nextLease < N,
    not(job.closeCalled),
    coordinatorStep(postAll(sys, ToJob(JLease(job.nextLease)))),
  }

  /** A pending lease's own signal aborts. */
  action cGiveUpOf(id: int): bool = all {
    id < job.nextLease,
    leaseOf(job, id).outcome == Pending,
    coordinatorReads(postAll(sys, ToJob(JGiveUp(id))), h2c, false, Set(id)),
  }

  /** The job disposes of a VM it was handed. */
  action cDisposeOf(id: int): bool = all {
    id < job.nextLease,
    leaseOf(job, id).outcome == HandedOut,
    leaseOf(job, id).exit == NoExit,
    not(vmOfLease(session, id).disposing),
    coordinatorStep(postAll(sys, ToJob(JDispose(id)))),
  }

  action cClose = all {
    not(job.closeCalled),
    coordinatorStep(postAll(sys, ToJob(JClose))),
  }

  /** The release (`JobHosts.release`) fulfils (`ok`), or rejects. */
  action cReleasedOf(ok: bool): bool = all {
    job.release == Releasing,
    coordinatorStep(postAll(sys, ToJob(JReleased(ok)))),
  }

  // --- Coordinator: the channel and the host's process

  /**
   * A message from the host arrives. One over the bound is refused from its
   * header (`streamChannel`'s `onInvalid`): the host is killed, and the
   * channel closes and ends at once.
   */
  action cReceive = all {
    hostUp,
    not(chanClosed),
    h2c.length() > 0,
    val m = h2c.head()
    val x =
      if (m == Oversized) {
        val killed = postAll(sys, ToSession(SKill))
        postAll({ ...killed, chanClosed: true }, ToSession(SEnded))
      } else postAll(sys, ToSession(SReceived(m)))
    coordinatorReads(x, h2c.tail(), isBreach(session, m), Set()),
  }

  /** The host closed its end, and the channel this one; its process `exited` first, if it did. */
  action cEofOf(exited: bool): bool = all {
    hostUp,
    hostClosed,
    h2c.length() == 0,
    not(chanClosed),
    val x = if (exited) postAll(sys, ToSession(SExited)) else sys
    coordinatorStep({ ...x, chanClosed: true }),
  }

  /** The channel's close handlers run. */
  action cEnd = all {
    hostUp,
    chanClosed,
    not(session.ended),
    coordinatorStep(postAll(sys, ToSession(SEnded))),
  }

  /** The pool closes, stopping the host on purpose (`HostProcess.dispose`). */
  action cStop = all {
    hostUp,
    not(chanClosed),
    coordinatorStep(postAll(sys, ToSession(SStop))),
  }

  /** A bound runs out. Only a compromised host lets one: an honest one is timely. */
  action cKill = all {
    hostUp,
    not(honest),
    not(chanClosed),
    coordinatorStep(postAll(sys, ToSession(SKill))),
  }

  // --- Coordinator: getting a host

  /** The pool gives the job its turn to have hosts (`granted`), or can't. */
  action eTurnOf(granted: bool): bool = all {
    job.turn == TAsked,
    coordinatorStep(postAll(sys, ToJob(JTurn(granted)))),
  }

  /**
   * The job's host process started, or didn't. Once the job was released,
   * its pool stopped it as it started (`HostProcess` tells its session once
   * attached).
   */
  action eHostStartOf(started: bool): bool = all {
    job.host == HostStarting,
    val x = postAll(sys, ToJob(JHostStarted(started)))
    coordinatorStep(if (started and job.release != NotReleased) postAll(x, ToSession(SStop)) else x),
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
    chanClosed,
    c2h.length() == 0,
    honestStep(hostEof(h), false),
  }

  // --- Compromised host

  /** Sends anything, about any VM. */
  action xSendOf(m: H2C): bool = all {
    hostUp,
    not(honest),
    not(forgerClosed),
    h2c.length() < MAX_FORGED,
    hostStep(h, List(m), false, false),
  }

  /** Reads a request, and ignores it. */
  action xReceive = all {
    hostUp,
    not(honest),
    c2h.length() > 0,
    hostStep(h, List(), true, forgerClosed),
  }

  /** Closes its end, or exits. */
  action xClose = all {
    hostUp,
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
  // Each answer of the environment is an action of its own, so that the
  // sampling plan can make failures rarer.
  action eTurnGranted = eTurnOf(true)
  action eTurnFailed = eTurnOf(false)
  action eHostStarted = eHostStartOf(true)
  action eHostFailed = eHostStartOf(false)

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
    eTurnGranted,
    eTurnFailed,
    eHostStarted,
    eHostFailed,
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
