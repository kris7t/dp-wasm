/**
 * The coordinator's side of one host: `HostSession`
 * (packages/core/src/remote/session.ts), one function per message it
 * receives (`receive`). Of a student host that may make no requests,
 * without timers or VM operations other than leasing and disposing. A VM is
 * named by its id on the wire, which the session picks; the job names it by
 * its lease (`ref`).
 */
module host_session {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"

  // ---------------------------------------------------------------------
  // State

  /** `LeaseState`. */
  type LeaseState = LPending | LHandedOut | LFailed(Failure)

  /** `SessionVm`: of the job's lease `ref`. */
  type SVm = { ref: int, lease: LeaseState, exit: Exit, disposing: bool }

  /** A request waiting for its reply (`Pending`). */
  type Req = LeaseReq(int) | DisposeReq(int)

  /** `Ending`: the first decided stands. */
  type Ending = NoEnding | Lost | Stopped

  type Session = {
    /** By VM id; those below `nextId` exist. */
    vms: int -> SVm,
    /** By the job's lease, the id of its VM. */
    ids: int -> int,
    nextId: int,
    /** In the order sent. */
    pending: List[Req],
    /** Failed, their handlers to run on `settle`. */
    rejected: List[Req],
    ending: Ending,
    lostReported: bool,
    /** This end closed the channel (or it ended). */
    closed: bool,
    /** Requests fail at once. */
    peerClosed: bool,
    /** The channel's close handlers ran. */
    ended: bool,
  }

  /**
   * A step of the session: its state, what it posts to the mailbox, the
   * requests it sends, and whether the channel is closed (sending on a
   * closed one fails; the session may close it).
   */
  type SS = { s: Session, posts: List[Msg], sent: List[C2H], chanClosed: bool }

  pure val noVm: SVm = { ref: -1, lease: LPending, exit: NoExit, disposing: false }

  /** A session that may lease `n` VMs. */
  pure def newSession(n: int): Session = {
    vms: 0.to(n - 1).mapBy(_ => noVm),
    ids: Map(),
    nextId: 0,
    pending: List(),
    rejected: List(),
    ending: NoEnding,
    lostReported: false,
    closed: false,
    peerClosed: false,
    ended: false,
  }

  // ---------------------------------------------------------------------
  // Queries

  pure def vmOf(s: Session, id: int): SVm = s.vms.get(id)

  /** The ids of the VMs it has, those below `nextId`. */
  pure def vmIds(s: Session): Set[int] = s.vms.keys().filter(id => id >= 0 and id < s.nextId)

  /** `#vmOf`: the id of the VM of the job's lease `ref`, or -1 if it has none. */
  pure def vmIdOf(s: Session, ref: int): int =
    if (s.ids.keys().contains(ref) and vmIds(s).contains(s.ids.get(ref))) s.ids.get(ref) else -1

  /** The VM of the job's lease `ref`, if it asked for one. */
  pure def vmOfLease(s: Session, ref: int): SVm = {
    val id = vmIdOf(s, ref)
    if (id < 0) noVm else vmOf(s, id)
  }

  /** `closedExit`: how a VM still there ends once the channel closes. */
  pure def closedExit(s: Session): Reason = if (s.ending == Stopped) Disposed else HostLost

  // ---------------------------------------------------------------------
  // Parts of a step

  pure def updVm(st: SS, id: int, f: SVm => SVm): SS =
    { ...st, s: { ...st.s, vms: st.s.vms.setBy(id, f) } }

  pure def post(st: SS, m: Msg): SS = { ...st, posts: st.posts.append(m) }

  pure def refuseLease(st: SS, id: int, f: Failure): SS =
    post(updVm(st, id, x => { ...x, lease: LFailed(f) }),
      ToJob(JLeaseFailed({ id: vmOf(st.s, id).ref, failure: f })))

  /** `#markExited`, reporting the end unless the caller does (`report`); of a VM it has, not yet ended. */
  pure def markExited(st: SS, id: int, r: Reason, report: bool): SS =
    if (not(vmIds(st.s).contains(id)) or vmOf(st.s, id).exit != NoExit) st
    else {
      val st1 = updVm(st, id, x => { ...x, exit: Ended(r) })
      if (report) post(st1, ToJob(JExited({ id: vmOf(st.s, id).ref, reason: r }))) else st1
    }

  pure def reportLost(st: SS): SS =
    if (st.s.lostReported or st.s.ending != Lost) st
    else post({ ...st, s: { ...st.s, lostReported: true } }, ToJob(JHostLost))

  pure def close(st: SS): SS =
    if (st.s.closed) st else { ...st, s: { ...st.s, closed: true }, chanClosed: true }

  /** `#end`: records why the host ends, reports it lost if it is, and closes the channel. */
  pure def end(st: SS, e: Ending): SS = {
    val recorded = if (st.s.ending == NoEnding) { ...st, s: { ...st.s, ending: e } } else st
    close(reportLost(recorded))
  }

  /** `#reject`: its handler runs on `settle`, posted with the first. */
  pure def reject(st: SS, req: Req): SS = {
    val st1 = if (st.s.rejected.length() == 0) post(st, ToSession(SSettle)) else st
    { ...st1, s: { ...st1.s, rejected: st1.s.rejected.append(req) } }
  }

  pure def stopPeer(st: SS): SS =
    if (st.s.peerClosed) st
    else {
      val st1 = { ...st, s: { ...st.s, peerClosed: true } }
      val st2 = st.s.pending.foldl(st1, (x, req) => reject(x, req))
      { ...st2, s: { ...st2.s, pending: List() } }
    }

  pure def closePeer(st: SS): SS = close(stopPeer(st))

  /** `#send`: sending on a closed channel closes it for good. */
  pure def send(st: SS, m: C2H): SS =
    if (st.chanClosed) closePeer(st) else { ...st, sent: st.sent.append(m) }

  /** `#request`: fails at once if the channel is closing. */
  pure def request(st: SS, req: Req, m: C2H): SS =
    if (st.s.peerClosed) reject(st, req)
    else send({ ...st, s: { ...st.s, pending: st.s.pending.append(req) } }, m)

  pure def breach(st: SS): SS = stopPeer(end(st, Lost))

  /** Removes `req` from the requests waiting; whether it was waiting. */
  pure def answered(st: SS, req: Req): (SS, bool) =
    ({ ...st, s: { ...st.s, pending: st.s.pending.select(x => x != req) } }, st.s.pending.select(x => x == req).length() > 0)

  // ---------------------------------------------------------------------
  // Messages

  /** `#lease`: creates the VM (ended already if the channel is closing), and asks for it. */
  pure def sLease(st: SS, ref: int): SS = {
    val id = st.s.nextId
    val st1 = updVm({ ...st, s: { ...st.s, ids: st.s.ids.put(ref, id), nextId: id + 1 } }, id, _ => { ...noVm, ref: ref })
    val st2 = if (st1.s.peerClosed) markExited(st1, id, closedExit(st1.s), true) else st1
    request(st2, LeaseReq(id), Lease(id))
  }

  pure def sGiveUp(st: SS, ref: int): SS = {
    val id = vmIdOf(st.s, ref)
    if (id >= 0 and vmOf(st.s, id).lease == LPending) refuseLease(st, id, FGivenUp) else st
  }

  /** `#dispose`. */
  pure def sDispose(st: SS, ref: int): SS = {
    val id = vmIdOf(st.s, ref)
    val v = vmOf(st.s, id)
    if (id < 0 or v.exit != NoExit or v.disposing) st
    else request(updVm(st, id, x => { ...x, disposing: true }), DisposeReq(id), Dispose(id))
  }

  /** `#channelEnded`. */
  pure def sEnded(st: SS): SS =
    if (st.s.ended) st
    else {
      val ending = if (st.s.ending == NoEnding) Lost else st.s.ending
      val st1 = { ...st, s: { ...st.s, ended: true, closed: true, ending: ending }, chanClosed: true }
      val r = closedExit(st1.s)
      val st2 = vmIds(st1.s).fold(st1, (x, id) => markExited(x, id, r, true))
      stopPeer(reportLost(st2))
    }

  /** `#settle`: the handlers of the requests that failed, told to the job at once. */
  pure def sSettle(st: SS): SS = {
    val r = closedExit(st.s)
    val failure = if (r == HostLost) FLost else FStopped
    val start = { st: { ...st, s: { ...st.s, rejected: List() } }, rejections: List() }
    val done = st.s.rejected.foldl(start, (acc, req) => match req {
      | LeaseReq(id) =>
        if (vmOf(acc.st.s, id).lease == LPending)
          {
            st: updVm(acc.st, id, x => { ...x, lease: LFailed(failure) }),
            rejections: acc.rejections.append(RFailed({ id: vmOf(acc.st.s, id).ref, failure: failure })),
          }
        else acc
      | DisposeReq(id) =>
        if (vmOf(acc.st.s, id).exit == NoExit)
          {
            st: markExited(acc.st, id, r, false),
            rejections: acc.rejections.append(RExited({ id: vmOf(acc.st.s, id).ref, reason: r })),
          }
        else acc
    })
    if (done.rejections.length() > 0) post(done.st, ToJob(JRejected(done.rejections))) else done.st
  }

  /** `#receive`: a message from the host (one over the bound never gets here). */
  pure def sReceived(st: SS, m: H2C): SS =
    if (st.s.closed) st
    else match m {
      | LeaseOk(id) =>
        val a = answered(st, LeaseReq(id))
        if (a._2 and vmOf(a._1.s, id).lease == LPending)
          post(updVm(a._1, id, x => { ...x, lease: LHandedOut }), ToJob(JLeased(vmOf(a._1.s, id).ref)))
        else a._1
      | LeaseErr(id) =>
        val a = answered(st, LeaseReq(id))
        if (a._2 and vmOf(a._1.s, id).lease == LPending) refuseLease(a._1, id, FRefused) else a._1
      | DisposeOk(id) =>
        val a = answered(st, DisposeReq(id))
        if (a._2) markExited(a._1, id, Disposed, true) else a._1
      | DisposeErr(id) =>
        val a = answered(st, DisposeReq(id))
        if (a._2) markExited(a._1, id, Unconfirmed, true) else a._1
      | Exited(e) =>
        // One that ended already may be reported again; one never leased can't be.
        if (e.id < st.s.nextId) markExited(st, e.id, e.reason, true) else breach(st)
      | ExitedInvalid(id) =>
        breach(if (id < st.s.nextId) markExited(st, id, Unconfirmed, true) else st)
      | Garbage => st
      // A student host may make none (`graderRequests: 0`).
      | Request => breach(st)
      | Oversized => st
    }

  /** `receive`. */
  pure def sessionReceive(st: SS, m: SMsg): SS = match m {
    | SLease(id) => sLease(st, id)
    | SGiveUp(id) => sGiveUp(st, id)
    | SDispose(id) => sDispose(st, id)
    | SStop => end(st, Stopped)
    | SKill => end(st, Lost)
    | SExited => end(st, Lost)
    | SReceived(h) => sReceived(st, h)
    | SEnded => sEnded(st)
    | SSettle => sSettle(st)
  }
}
