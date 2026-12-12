/**
 * The coordinator's side of one host, `HostSession`
 * (packages/core/src/remote/session.ts), with the coordinator's end of the
 * channel, as a component indexed by lease (see "Reducing over leases" in
 * docs/formal-verification.md): a shared state, and an entry per lease,
 * which is also the VM of the lease (the code numbers its VMs; the model
 * needs no numbers). Of a student host that may make no requests, without
 * timers or VM operations other than leasing and disposing.
 *
 * It follows `host_session.qnt` (the composed model's), but for what the
 * form asks:
 * - The requests waiting and those that failed are per lease, not lists:
 *   the order in which those that fail together are reported is free.
 * - A step about one lease never touches another's entry. When it stops the
 *   peer (a send on a closed channel, a breach), every request still
 *   waiting has failed: that is recorded once, in the shared state, and a
 *   request waiting counts as failed once the peer stopped. Its `settle` is
 *   posted then, whether or not some request was waiting (a `settle` with
 *   nothing to report reports nothing).
 * - A global step that stops the peer fails the requests waiting at once,
 *   and posts its `settle` only if some did: that is its effect.
 * - What it posts to itself (`settle`) is a flag, read by its own event: at
 *   most one is waiting, since it is posted only when none is.
 */
module session {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"

  type SEnding = SNoEnding | SLost | SStopped

  type SessionShared = {
    ending: SEnding,
    lostReported: bool,
    /** This end closed the channel (or it ended). */
    closed: bool,
    /** Requests fail at once; those waiting have failed. */
    peerClosed: bool,
    /** The channel's close handlers ran. */
    ended: bool,
    /** The coordinator's end of the channel is closed: nothing more is sent, or read. */
    chanClosed: bool,
    /** `settle` posted to itself, not read yet (one at most: see \`postSettle\`). */
    settlePending: bool,
    /** Some request failed and waits for its `settle`. */
    rejecting: bool,
    /** Ghost: it read a message that breaks the protocol. */
    breached: bool,
  }

  type SessionVm = {
    /** The job asked for it: it exists. */
    asked: bool,
    lease: LeaseState,
    exit: Exit,
    disposing: bool,
    pendingLease: bool,
    pendingDispose: bool,
    rejectedLease: bool,
    rejectedDispose: bool,
  }

  /** `LeaseState`. */
  type LeaseState = LPending | LHandedOut | LFailed(Failure)

  pure val sessionSharedInit: SessionShared = {
    ending: SNoEnding,
    lostReported: false,
    closed: false,
    peerClosed: false,
    ended: false,
    chanClosed: false,
    settlePending: false,
    rejecting: false,
    breached: false,
  }

  pure val noSessionVm: SessionVm = {
    asked: false,
    lease: LPending,
    exit: NoExit,
    disposing: false,
    pendingLease: false,
    pendingDispose: false,
    rejectedLease: false,
    rejectedDispose: false,
  }

  /**
   * Representatives of the other leases' entries (see "Reducing over
   * leases"): what a step about another lease may do is what it does on one
   * of these, which \`Cover\` checks.
   */
  pure val SESSION_VM_REPS: Set[SessionVm] = {
    val handedOut = { ...noSessionVm, asked: true, lease: LHandedOut }
    Set(noSessionVm, handedOut, { ...handedOut, lease: LPending, pendingLease: true })
  }


  /** `closedExit`: how a VM still there ends once the channel closes. */
  pure def closedExit(g: SessionShared): Reason = if (g.ending == SStopped) Disposed else HostLost

  /** Whether a request counts as failed: failed, or waiting once the peer stopped. */
  pure def leaseRejected(g: SessionShared, e: SessionVm): bool = e.rejectedLease or (e.pendingLease and g.peerClosed)
  pure def disposeRejected(g: SessionShared, e: SessionVm): bool = e.rejectedDispose or (e.pendingDispose and g.peerClosed)

  // ---------------------------------------------------------------------
  // A step about a lease

  type SessionAbout = {
    g: SessionShared,
    e: SessionVm,
    out_toJob: List[SessionToJob],
    glob_toJob: List[SessionToJob],
    out_toHost: List[ToHostP],
    glob_toHost: List[ToHostP],
  }

  pure def start(g: SessionShared, e: SessionVm): SessionAbout =
    { g: g, e: e, out_toJob: List(), glob_toJob: List(), out_toHost: List(), glob_toHost: List() }

  pure def tellJob(st: SessionAbout, m: SessionToJob): SessionAbout = { ...st, out_toJob: st.out_toJob.append(m) }

  pure def reportLost(st: SessionAbout): SessionAbout =
    if (st.g.lostReported or st.g.ending != SLost) st
    else { ...st, g: { ...st.g, lostReported: true }, glob_toJob: st.glob_toJob.append(SjHostLost) }

  /** `#close`: the stream to the host ends as this end closes. */
  pure def close(st: SessionAbout): SessionAbout =
    if (st.g.closed) st
    else {
      val st1 = { ...st, g: { ...st.g, closed: true, chanClosed: true } }
      if (st.g.chanClosed) st1 else { ...st1, glob_toHost: st1.glob_toHost.append(CoordinatorEnd) }
    }

  /** `#end`: records why the host ends, reports it lost if it is, and closes the channel. */
  pure def end(st: SessionAbout, e: SEnding): SessionAbout = {
    val recorded = if (st.g.ending == SNoEnding) { ...st, g: { ...st.g, ending: e } } else st
    close(reportLost(recorded))
  }

  /** Posts `settle`, unless one waits already. */
  pure def postSettle(g: SessionShared): SessionShared =
    if (g.rejecting) g else { ...g, settlePending: true, rejecting: true }

  /** `#stopPeer`, from a step about a lease: the requests waiting have failed. */
  pure def stopPeer(st: SessionAbout): SessionAbout =
    if (st.g.peerClosed) st else { ...st, g: postSettle({ ...st.g, peerClosed: true }) }

  pure def closePeer(st: SessionAbout): SessionAbout = close(stopPeer(st))

  /** `#breach`: the host broke the protocol, so it is lost. */
  pure def breach(st: SessionAbout): SessionAbout =
    stopPeer(end({ ...st, g: { ...st.g, breached: true } }, SLost))

  /** `#markExited`, reporting the end unless the caller does. */
  pure def markExited(st: SessionAbout, r: Reason, report: bool): SessionAbout =
    if (st.e.exit != NoExit) st
    else {
      val st1 = { ...st, e: { ...st.e, exit: Ended(r) } }
      if (report) tellJob(st1, SjExited(r)) else st1
    }

  pure def refuseLease(st: SessionAbout, f: Failure): SessionAbout =
    tellJob({ ...st, e: { ...st.e, lease: LFailed(f) } }, SjLeaseFailed(f))

  /** `#send`: sending on a closed channel closes it for good. */
  pure def send(st: SessionAbout, m: ToHostP): SessionAbout =
    if (st.g.chanClosed) closePeer(st) else { ...st, out_toHost: st.out_toHost.append(m) }

  /** `#request`: fails at once if the peer stopped. */
  pure def requestLease(st: SessionAbout): SessionAbout =
    if (st.g.peerClosed) { ...st, e: { ...st.e, rejectedLease: true }, g: postSettle(st.g) }
    else send({ ...st, e: { ...st.e, pendingLease: true } }, VmLease)

  pure def requestDispose(st: SessionAbout): SessionAbout =
    if (st.g.peerClosed) { ...st, e: { ...st.e, rejectedDispose: true }, g: postSettle(st.g) }
    else send({ ...st, e: { ...st.e, pendingDispose: true } }, VmDispose)

  /** What the job tells it about a lease. */
  pure def sessionJob(g: SessionShared, e: SessionVm, m: JobToSession): SessionAbout = {
    val st = start(g, e)
    match m {
      // `#lease`: the VM exists, ended already if the peer stopped, and is asked for.
      | JsLease =>
        val st1 = { ...st, e: { ...noSessionVm, asked: true } }
        val st2 = if (g.peerClosed) markExited(st1, closedExit(g), true) else st1
        requestLease(st2)
      | JsGiveUp => if (e.asked and e.lease == LPending) refuseLease(st, FGivenUp) else st
      // `#dispose`.
      | JsDispose =>
        if (not(e.asked) or e.exit != NoExit or e.disposing) st
        else requestDispose({ ...st, e: { ...e, disposing: true } })
      | JsStop => st
    }
  }

  /** A message from the host about a VM: nothing once this end closed (`#receive`). */
  pure def sessionWire(g: SessionShared, e: SessionVm, m: FromHostP): SessionAbout = {
    val st = start(g, e)
    if (g.chanClosed or g.closed) st
    else match m {
      | VmLeaseOk =>
        if (e.pendingLease and e.lease == LPending)
          tellJob({ ...st, e: { ...e, pendingLease: false, lease: LHandedOut } }, SjLeased)
        else { ...st, e: { ...e, pendingLease: false } }
      | VmLeaseErr =>
        if (e.pendingLease and e.lease == LPending) refuseLease({ ...st, e: { ...e, pendingLease: false } }, FRefused)
        else { ...st, e: { ...e, pendingLease: false } }
      | VmDisposeOk => if (e.pendingDispose) markExited({ ...st, e: { ...e, pendingDispose: false } }, Disposed, true) else st
      | VmDisposeErr =>
        if (e.pendingDispose) markExited({ ...st, e: { ...e, pendingDispose: false } }, Unconfirmed, true) else st
      // One that ended already may be reported again; one never leased can't be.
      | VmExited(r) => if (e.asked) markExited(st, r, true) else breach(st)
      | VmExitedInvalid => breach(if (e.asked) markExited(st, Unconfirmed, true) else st)
      | _ => st
    }
  }

  // ---------------------------------------------------------------------
  // Global steps: each lease's part, then the shared part

  /** A lease's part: its entry, whether a request of it failed now (the effect), and what it tells about it. */
  type SessionEach = { e: SessionVm, f: bool, out_toJob: List[SessionToJob], out_toHost: List[ToHostP] }

  type SessionAfter = { g: SessionShared, glob_toJob: List[SessionToJob], glob_toHost: List[ToHostP] }

  pure def keep(e: SessionVm): SessionEach = { e: e, f: false, out_toJob: List(), out_toHost: List() }

  /** `#stopPeer` in a global step: the requests waiting fail now. */
  pure def failWaiting(g: SessionShared, e: SessionVm): SessionEach =
    if (g.peerClosed) keep(e)
    else {
      e: { ...e, pendingLease: false, pendingDispose: false, rejectedLease: e.rejectedLease or e.pendingLease, rejectedDispose: e.rejectedDispose or e.pendingDispose },
      f: e.pendingLease or e.pendingDispose,
      out_toJob: List(),
      out_toHost: List(),
    }

  /** Then the peer stopped, and `settle` is posted if a request failed. */
  pure def peerStopped(st: SessionAfter, f: bool): SessionAfter =
    if (st.g.peerClosed) st
    else { ...st, g: if (f) postSettle({ ...st.g, peerClosed: true }) else { ...st.g, peerClosed: true } }

  pure def afterOf(st: SessionAbout): SessionAfter = { g: st.g, glob_toJob: st.glob_toJob, glob_toHost: st.glob_toHost }

  pure def noVmAbout(g: SessionShared): SessionAbout = start(g, noSessionVm)

  /** The job stops the host on purpose. */
  pure def jobEach(g: SessionShared, e: SessionVm, m: JobToSession): SessionEach = keep(e)
  pure def jobAfter(g: SessionShared, m: JobToSession, f: bool): SessionAfter =
    if (m == JsStop) afterOf(end(noVmAbout(g), SStopped)) else afterOf(noVmAbout(g))

  /**
   * A global message from the host: a request breaks the protocol (the
   * requests waiting fail); a frame over the bound kills the host (its end
   * closes as the session ends it; the close handlers run later); the end
   * of the host's stream closes this end too.
   */
  pure def wireEach(g: SessionShared, e: SessionVm, m: FromHostP): SessionEach =
    if (g.chanClosed or g.closed) keep(e)
    else if (m == HostRequest) failWaiting({ ...g, ending: if (g.ending == SNoEnding) SLost else g.ending }, e)
    else keep(e)

  pure def wireAfter(g: SessionShared, m: FromHostP, f: bool): SessionAfter =
    if (g.chanClosed) afterOf(noVmAbout(g))
    else match m {
      | HostEnd =>
        { g: { ...g, chanClosed: true }, glob_toJob: List(), glob_toHost: List(CoordinatorEnd) }
      | HostOversized => afterOf(end(noVmAbout({ ...g, breached: true }), SLost))
      | HostRequest =>
        if (g.closed) afterOf(noVmAbout(g))
        else peerStopped(afterOf(end(noVmAbout({ ...g, breached: true }), SLost)), f)
      | _ => afterOf(noVmAbout(g))
    }

  /** Its process exited, a bound ran out, or its pool stops it. */
  pure def processEach(g: SessionShared, e: SessionVm, m: ProcessEvent): SessionEach = keep(e)
  pure def processAfter(g: SessionShared, m: ProcessEvent, f: bool): SessionAfter = match m {
    | PExited => afterOf(end(noVmAbout(g), SLost))
    | PKill => afterOf(end(noVmAbout(g), SLost))
    | PStop => afterOf(end(noVmAbout(g), SStopped))
  }

  /** What it does by itself: it reads a `settle` it posted, and the channel's close handlers run once its end closed. */
  type SessionEvent = Settle | ChannelEnded

  pure val SESSION_EVENTS: Set[SessionEvent] = Set(Settle, ChannelEnded)

  pure def sessionGuard(g: SessionShared, v: SessionEvent): bool = match v {
    | Settle => g.settlePending
    | ChannelEnded => g.chanClosed and not(g.ended)
  }

  /** `#channelEnded`: how the host ended, decided now if it wasn't. */
  pure def endedEnding(g: SessionShared): SEnding = if (g.ending == SNoEnding) SLost else g.ending

  pure def sessionEach(g: SessionShared, e: SessionVm, v: SessionEvent): SessionEach = match v {
    // `#settle`: each request that failed is reported, its lease failed or its VM ended.
    | Settle =>
      val failure = if (closedExit(g) == HostLost) FLost else FStopped
      val r = closedExit(g)
      val leaseFails = leaseRejected(g, e) and e.lease == LPending
      val exits = disposeRejected(g, e) and e.exit == NoExit
      val e1 = {
        ...e,
        rejectedLease: false,
        rejectedDispose: false,
        pendingLease: e.pendingLease and not(g.peerClosed),
        pendingDispose: e.pendingDispose and not(g.peerClosed),
        lease: if (leaseFails) LFailed(failure) else e.lease,
        exit: if (exits) Ended(r) else e.exit,
      }
      val outs = (if (leaseFails) List(SjRejectedLease(failure)) else List())
        .concat(if (exits) List(SjRejectedExit(r)) else List())
      { e: e1, f: false, out_toJob: outs, out_toHost: List() }
    // `#channelEnded`: every VM still there ends, and the requests waiting fail.
    | ChannelEnded =>
      val g1 = { ...g, ending: endedEnding(g) }
      val st = markExited({ ...start(g1, e), g: g1 }, closedExit(g1), e.asked)
      val st1 = if (e.asked) st else { ...st, e: e, out_toJob: List() }
      val w = failWaiting(g1, st1.e)
      { e: w.e, f: w.f, out_toJob: st1.out_toJob, out_toHost: List() }
  }

  pure def sessionAfter(g: SessionShared, v: SessionEvent, f: bool): SessionAfter = match v {
    | Settle => { g: { ...g, settlePending: false, rejecting: false }, glob_toJob: List(), glob_toHost: List() }
    | ChannelEnded =>
      val g1 = { ...g, ended: true, closed: true, chanClosed: true, ending: endedEnding(g) }
      val st = reportLost(noVmAbout(g1))
      peerStopped(afterOf(st), f)
  }

  /** It reads each frame, and takes its own events, fairly. */
  pure def sessionFair(v: SessionEvent): bool = true

  // ---------------------------------------------------------------------
  // Local properties

  /** A message that breaks the protocol makes the host lost, and closes the channel. */
  pure def breachMakesLost(g: SessionShared): bool = g.breached implies (g.ending == SLost and g.chanClosed)

  // ---------------------------------------------------------------------
  // Effects: whether some request failed now.

  pure val SESSION_EFFECTS: Set[bool] = Set(false, true)
}
