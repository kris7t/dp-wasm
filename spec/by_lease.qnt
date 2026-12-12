/**
 * The `by_lease` abstraction (see "Concrete and abstract" in
 * docs/formal-verification.md): the system as seen by one of the job's
 * leases `v`, by its number (`ref`). Each link's messages, as they are to
 * `v` (`alpha_<link>`), and each part's state mapped onto its abstract
 * counterpart's. What is about a VM, by its id on the wire, no lease can
 * tell is its own: a lease sees only that there was such a message.
 */
module by_lease {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import by_lease_messages.* from "./by_lease_messages"
  import host_session.* from "./host_session"
  import session_component as C_HostSession from "./session_component"
  import job_requests as C_FromJob from "./job_requests"
  import host_frames as C_AnyHost from "./host_frames"
  import process_events as C_AnyProcess from "./process_events"
  import pool_events as C_PoolStops from "./pool_events"
  import by_lease_session as A_HostSession from "./by_lease_session"
  import by_lease_job_requests as A_FromJob from "./by_lease_job_requests"
  import by_lease_host_frames as A_AnyHost from "./by_lease_host_frames"
  import by_vm_process_events as A_AnyProcess from "./by_vm_process_events"
  import by_vm_pool_events as A_PoolStops from "./by_vm_pool_events"
  import job_port_observer as C_JobPort from "./job_port_observer"
  import by_lease_job_port as A_JobPort from "./by_lease_job_port"

  /** A view is a lease, by its number: never negative, as a negative one names none. */
  pure def isView(v: int): bool = v >= 0

  // ---------------------------------------------------------------------
  // Links

  /** A request is to `v` if about it; the stop, and one about no lease there could be, are to every lease. */
  pure def alpha_jobToSession(m: SMsg, v: int): List[JobAsk] = {
    pure def about(r: int, x: JobAsk): List[JobAsk] = if (r < 0) List(AskInvalid) else if (r == v) List(x) else List()
    match m {
      | SLease(r) => about(r, AskLease)
      | SGiveUp(r) => about(r, AskGiveUp)
      | SDispose(r) => about(r, AskDispose)
      | SStop => List(AskStop)
      | _ => List(AskInvalid)
    }
  }

  pure def rejectionRef(x: Rejection): int = match x { | RFailed(f) => f.id | RExited(e) => e.id }

  /**
   * What the session tells is to `v` if about it; the host's loss, and what
   * is about no lease there could be, are to every lease. A batch of failed
   * requests is to `v` as the part of it about `v`, if any.
   */
  pure def alpha_sessionToJob(m: JMsg, v: int): List[JobTold] = {
    pure def about(r: int, x: JobTold): List[JobTold] = if (r < 0) List(ToldOther) else if (r == v) List(x) else List()
    match m {
      | JLeased(r) => about(r, ToldLeased)
      | JLeaseFailed(f) => about(f.id, ToldFailed(f.failure))
      | JExited(e) => about(e.id, ToldExited(e.reason))
      | JRejected(l) =>
        if (l.foldl(false, (b, x) => b or rejectionRef(x) < 0)) List(ToldOther)
        else {
          val mine = l.foldl({ leases: List(), exits: List() }, (acc, x) => match x {
            | RFailed(f) => if (f.id == v) { ...acc, leases: acc.leases.append(f.failure) } else acc
            | RExited(e) => if (e.id == v) { ...acc, exits: acc.exits.append(e.reason) } else acc
          })
          if (mine.leases.length() + mine.exits.length() == 0) List() else List(ToldRejected(mine))
        }
      | JHostLost => List(ToldLost)
      | _ => List(ToldOther)
    }
  }

  /** Every request to the host is to every lease, as one about some VM. */
  pure def alpha_c2h(m: ToHostFrame, v: int): List[HostAsked] = match m {
    | ToHostMsg(_) => List(AskedVm)
    | ToHostEnd => List(AskedEnd)
  }

  pure def alpha_h2c(m: FromHostFrame, v: int): List[HostTold] = match m {
    | FromHostMsg(_) => List(HeardFrame)
    | FromHostEnd => List(HeardEnd)
  }

  pure def alpha_exit(m: ProcessEvent, v: int): List[ProcessEvent] = List(m)

  pure def alpha_pool(m: ProcessEvent, v: int): List[ProcessEvent] = List(m)

  // ---------------------------------------------------------------------
  // The session

  /** `HostSession` as its contract toward the job sees lease `v`. */
  pure def f_HostSession(st: C_HostSession::SessionState, v: int): A_HostSession::ByLeaseSessionState = {
    val asked = vmIdOf(st.s, v) >= 0
    val vm = vmOfLease(st.s, v)
    {
      asked: asked,
      givenUp: st.gaveUp.contains(v),
      answered: asked and vm.lease != LPending,
      exitReported: asked and vm.exit != NoExit,
      closed: st.chanClosed,
      stopped: st.s.ending == Stopped,
      lostReported: st.s.lostReported,
    }
  }

  /** A request it waits for, or that failed, is about a VM it has. */
  pure def reqOk(s: Session, req: Req): bool = match req {
    | LeaseReq(id) => vmIds(s).contains(id)
    | DisposeReq(id) => vmIds(s).contains(id)
  }

  /**
   * The session has a VM for each lease the job asked, one each, and none
   * other; a lease given up was answered. It reported the host lost
   * exactly if lost is how it ends. Requests failed only once it stopped
   * waiting for replies, which it does only once the channel closed; it
   * posts `settle` to itself while a failed request waits for it.
   */
  pure def inv_HostSession(
    st: C_HostSession::SessionState,
    job: C_FromJob::JobRequestsState,
    pool: C_PoolStops::PoolEventsState,
    process: C_AnyProcess::ProcessEventsState,
    wire: C_AnyHost::HostFramesState,
    v: int,
  ): bool = {
    val s = st.s
    val ids = vmIds(s)
    and {
      // Its VMs, of the job's leases.
      s.nextId >= 0,
      s.vms.keys().forall(w => w >= 0 and w < s.nextId),
      job.asked.forall(r => r >= 0),
      ids.forall(w => job.asked.contains(vmOf(s, w).ref)),
      ids.forall(w => ids.forall(u => u != w implies vmOf(s, u).ref != vmOf(s, w).ref)),
      job.asked.contains(v) iff vmIdOf(s, v) >= 0,
      st.gaveUp == job.gaveUp,
      job.gaveUp.subseteq(job.asked),
      st.gaveUp.contains(v) implies vmOfLease(s, v).lease != LPending,
      // How it ends.
      s.lostReported iff s.ending == Lost,
      // The channel.
      s.closed implies st.chanClosed,
      s.peerClosed implies st.chanClosed,
      st.endSent implies st.chanClosed,
      s.ended implies s.closed,
      s.peerClosed implies s.pending == List(),
      s.rejected != List() implies s.peerClosed,
      // What waits.
      s.pending.foldl(true, (b, req) => b and reqOk(s, req)),
      s.rejected.foldl(true, (b, req) => b and reqOk(s, req)),
      (st.own == List() and s.rejected == List()) or (st.own == List(SSettle) and s.rejected != List()),
    }
  }

  // ---------------------------------------------------------------------
  // Its assumptions

  pure def f_FromJob(e: C_FromJob::JobRequestsState, v: int): A_FromJob::ByLeaseJobRequestsState = {
    asked: e.asked.contains(v),
    gaveUp: e.gaveUp.contains(v),
    disposedOnce: e.disposedOnce.contains(v),
    disposedTwice: e.disposedTwice.contains(v),
    stopped: e.stopped,
  }

  /** The job asked for leases by their numbers, never negative. */
  pure def inv_FromJob(e: C_FromJob::JobRequestsState, v: int): bool = e.asked.forall(r => r >= 0)

  pure def f_AnyHost(e: C_AnyHost::HostFramesState, v: int): A_AnyHost::ByLeaseHostFramesState = { ended: e.ended }
  pure def inv_AnyHost(e: C_AnyHost::HostFramesState, v: int): bool = true
  pure def f_AnyProcess(e: C_AnyProcess::ProcessEventsState, v: int): A_AnyProcess::ByVmProcessEventsState = { exited: e.exited }
  pure def inv_AnyProcess(e: C_AnyProcess::ProcessEventsState, v: int): bool = true
  pure def f_PoolStops(e: C_PoolStops::PoolEventsState, v: int): A_PoolStops::ByVmPoolEventsState = { stopped: e.stopped }
  pure def inv_PoolStops(e: C_PoolStops::PoolEventsState, v: int): bool = true

  // ---------------------------------------------------------------------
  // The job port's properties

  pure def f_JobPort(o: C_JobPort::JobPortState, v: int): A_JobPort::ByLeaseJobPortState = {
    asked: o.asked.contains(v),
    gaveUp: o.gaveUp.contains(v),
    answered: o.answered.contains(v),
    exited: o.exited.contains(v),
    rejected: o.rejected.contains(v),
    breached: o.garbled or o.breached.contains(v),
    stopAsked: o.stopAsked,
    lost: o.lost,
    lostBadly: o.lostBadly,
    closed: o.closed,
  }

  /** What the observer records is of leases there could be. */
  pure def inv_JobPort(o: C_JobPort::JobPortState, v: int): bool = and {
    o.answered.forall(r => r >= 0),
    o.exited.forall(r => r >= 0),
    o.rejected.forall(r => r >= 0),
    o.breached.forall(r => r >= 0),
  }
}
