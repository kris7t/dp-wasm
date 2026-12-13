/**
 * The `by_vm` abstraction (see "Concrete and abstract" in
 * docs/formal-verification.md): the system as seen by one lease `v`, its
 * VM's id. Each link's messages, as they are to `v` (`alpha_<link>`), and
 * each part's state mapped onto its abstract counterpart's.
 */
module by_vm {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import by_vm_messages.* from "./by_vm_messages"
  import host.* from "./host"
  import host_session.* from "./host_session"
  import host_server as C_HostServer from "./host_server"
  import host_requests as C_ToHost from "./host_requests"
  import by_vm_honest_host as A_HonestHost from "./by_vm_honest_host"
  import by_vm_host_requests as A_ToHost from "./by_vm_host_requests"
  import session_component as C_HostSession from "./session_component"
  import job_requests as C_FromJob from "./job_requests"
  import host_frames as C_AnyHost from "./host_frames"
  import process_events as C_AnyProcess from "./process_events"
  import pool_events as C_PoolStops from "./pool_events"
  import by_vm_session as A_HostSession from "./by_vm_session"
  import by_vm_host_frames as A_AnyHost from "./by_vm_host_frames"
  import by_vm_process_events as A_AnyProcess from "./by_vm_process_events"
  import by_vm_pool_events as A_PoolStops from "./by_vm_pool_events"
  import port_observer as C_HostPort from "./port_observer"
  import by_vm_host_port as A_HostPort from "./by_vm_host_port"

  /** A view is a VM, by its id on the wire: never negative, as a negative one names none. */
  pure def isView(v: int): bool = v >= 0

  // ---------------------------------------------------------------------
  // Links

  /** A request is to `v` if it is about its VM; the end of the stream, and one about no VM there could be, are to every VM. */
  pure def alpha_c2h(m: ToHostFrame, v: int): List[LeaseRequest] = match m {
    | ToHostMsg(c) => match c {
      | Lease(id) => if (id < 0) List(AInvalid) else if (id == v) List(ALease) else List()
      | Dispose(id) => if (id < 0) List(AInvalid) else if (id == v) List(ADispose) else List()
    }
    | ToHostEnd => List(AEnd)
  }

  /** A reply or report is to `v` if it is about its VM; what is about no VM (nothing, or a negative id) is to every VM. */
  pure def alpha_h2c(m: FromHostFrame, v: int): List[FromHostP] = match m {
    | FromHostMsg(h) => {
      val about = match h {
        | LeaseOk(id) => id
        | LeaseErr(id) => id
        | DisposeOk(id) => id
        | DisposeErr(id) => id
        | Exited(e) => e.id
        | ExitedInvalid(id) => id
        | _ => -1
      }
      if (about < 0) {
        match h { | Request => List(HostRequest) | Oversized => List(HostOversized) | _ => List(HostGarbage) }
      } else if (about != v) List()
      else match h {
        | LeaseOk(_) => List(VmLeaseOk)
        | LeaseErr(_) => List(VmLeaseErr)
        | DisposeOk(_) => List(VmDisposeOk)
        | DisposeErr(_) => List(VmDisposeErr)
        | Exited(e) => List(VmExited(e.reason))
        | ExitedInvalid(_) => List(VmExitedInvalid)
        | _ => List(HostGarbage)
      }
    }
    | FromHostEnd => List(HostEnd)
  }

  pure def alpha_exit(m: ProcessEvent, v: int): List[ProcessEvent] = List(m)

  pure def alpha_pool(m: ProcessEvent, v: int): List[ProcessEvent] = List(m)

  /** The job asks about its leases, by its own ids: nothing to a VM's view (of a type with nothing to tell). */
  pure def alpha_jobToSession(m: SMsg, v: int): List[bool] = List()

  pure def alpha_sessionToJob(m: JMsg, v: int): List[bool] = List()

  // ---------------------------------------------------------------------
  // Parts

  /** `HostServer` as the honest host's contract sees VM `v`. */
  pure def f_HostServer(st: C_HostServer::HostServerState, v: int): A_HonestHost::HonestHostState = {
    val r = C_HostServer::recAt(st.h, v)
    val confirmed = st.confirmed.contains(v)
    val refused = (r.phase == HRejected and r.removed) or (r.phase == HNone and st.refused.contains(v))
    {
      lease: match r.phase {
        | HNone => if (st.refused.contains(v)) A_HonestHost::LRefused else A_HonestHost::LNotAsked
        | HPending => A_HonestHost::LAsked
        | HResolved => A_HonestHost::LGranted
        | HRejected => if (r.removed) A_HonestHost::LRefused else A_HonestHost::LAsked
      },
      exitReported: r.sentExit,
      disposal: if (confirmed) A_HonestHost::DConfirmed else if (r.disposeWaiting) A_HonestHost::DAsked else A_HonestHost::DNotAsked,
      gone: refused or confirmed,
      closed: st.h.exited,
      ended: st.h.exited,
      exited: st.h.exited,
    }
  }

  /** What the coordinator has sent, as `v` sees it. */
  pure def f_ToHost(e: C_ToHost::HostRequestsState, v: int): A_ToHost::LeaseHostRequestsState =
    { leased: e.leased.contains(v), disposed: e.disposed.contains(v), closed: e.ended }

  /** What the coordinator has sent: leases of ids not negative; disposals of VMs leased. */
  pure def inv_ToHost(e: C_ToHost::HostRequestsState, v: int): bool = and {
    e.leased.forall(id => id >= 0),
    e.disposed.contains(v) implies e.leased.contains(v),
  }

  /** `HostServer`'s record of VM `v` is consistent, and agrees with what the coordinator sent of it. */
  pure def inv_HostServer(st: C_HostServer::HostServerState, en: C_ToHost::HostRequestsState, v: int): bool = {
    val r = C_HostServer::recAt(st.h, v)
    val ex = st.h.exited
    val settled = r.phase == HResolved or r.phase == HRejected
    and {
      st.h.exited == en.ended,
      en.leased.contains(v) implies v <= st.h.lastId,
      st.refused.contains(v) implies en.leased.contains(v),
      (r.phase == HNone and en.leased.contains(v)) implies st.refused.contains(v),
      st.refused.contains(v) implies (r.phase == HNone or r.phase == HRejected),
      st.h.recs.keys().forall(id => id >= 0),
      inv_ToHost(en, v),
      en.leased.contains(v) implies st.h.recs.keys().contains(v),
      st.confirmed.contains(v) implies en.disposed.contains(v),
      (r.phase == HNone) implies (r.vm == HNoVm and not(r.disposeWaiting) and not(r.removed) and not(r.sentExit) and (r.aborted implies ex)),
      (r.phase != HNone) implies en.leased.contains(v),
      r.sentExit implies vmEnded(r.vm),
      (vmEnded(r.vm) and not(ex)) implies r.sentExit,
      (r.phase == HResolved) implies (r.vm != HNoVm and r.vm != HBooting),
      (r.phase == HRejected) implies (r.vm != HBooting and r.vm != HRunning),
      r.removed implies (settled and (r.vm == HNoVm or vmEnded(r.vm))),
      (not(ex) and settled and (r.vm == HNoVm or vmEnded(r.vm))) implies r.removed,
      r.disposeWaiting implies en.disposed.contains(v),
      (r.aborted and not(ex)) implies r.disposeWaiting,
      r.disposeWaiting implies r.aborted,
      (r.disposeWaiting and not(ex)) implies (r.vm != HBooting and r.vm != HRunning),
      (r.vm == HStopping) implies (r.disposeWaiting or r.phase == HRejected),
      (r.vm == HBooting) implies (r.phase == HPending and not(r.aborted)),
      (r.vm == HRunning) implies (r.phase == HResolved and not(r.aborted)),
      st.confirmed.contains(v) implies (r.removed or (r.phase == HNone and st.refused.contains(v))),
      (en.disposed.contains(v) and not(r.disposeWaiting)) implies st.confirmed.contains(v),
      (r.removed and r.disposeWaiting) implies st.confirmed.contains(v),
    }
  }

  // ---------------------------------------------------------------------
  // The session's side of the channel

  /** What the session sent the host, as VM `v` sees it. */
  pure def f_HostSession(st: C_HostSession::SessionState, v: int): A_HostSession::ByVmSessionState =
    { leased: st.leased.contains(v), disposed: st.disposed.contains(v), closed: st.endSent }

  /** The VM a request is about. */
  pure def reqVm(req: Req): int = match req { | LeaseReq(id) => id | DisposeReq(id) => id }

  /** Whether a request about VM `v` waits for its reply. */
  pure def waits(s: Session, v: int): bool = s.pending.foldl(false, (b, req) => b or reqVm(req) == v)

  /**
   * What the session sent of VM `v`: a lease only of a VM it numbered, a
   * disposal only of one leased, and being disposed of; nothing once it
   * ended its stream. While the channel is open, the session isn't closing,
   * and it has VM `v`, or waits for a reply about it, only if it asked the
   * host to lease it. All it posts to itself is `settle`.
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
    val has = s.vms.keys().contains(v)
    and {
      s.nextId >= 0,
      st.leased.contains(v) implies (v >= 0 and v < s.nextId),
      st.disposed.contains(v) implies (st.leased.contains(v) and has and s.vms.get(v).disposing),
      st.endSent implies st.chanClosed,
      not(st.chanClosed) implies (not(s.closed) and not(s.peerClosed) and s.rejected == List()),
      (not(st.chanClosed) and (has or waits(s, v))) implies st.leased.contains(v),
      st.own.foldl(true, (b, m) => b and m == SSettle),
    }
  }

  pure def f_AnyHost(e: C_AnyHost::HostFramesState, v: int): A_AnyHost::ByVmHostFramesState = { ended: e.ended }
  pure def inv_AnyHost(e: C_AnyHost::HostFramesState, v: int): bool = true
  pure def f_AnyProcess(e: C_AnyProcess::ProcessEventsState, v: int): A_AnyProcess::ByVmProcessEventsState = { exited: e.exited }
  pure def inv_AnyProcess(e: C_AnyProcess::ProcessEventsState, v: int): bool = true
  pure def f_PoolStops(e: C_PoolStops::PoolEventsState, v: int): A_PoolStops::ByVmPoolEventsState = { stopped: e.stopped }
  pure def inv_PoolStops(e: C_PoolStops::PoolEventsState, v: int): bool = true

  // ---------------------------------------------------------------------
  // The channel's properties

  pure def f_HostPort(o: C_HostPort::PortObserverState, v: int): A_HostPort::ByVmHostPortState = {
    leased: o.leased.contains(v),
    disposed: o.disposed.contains(v),
    answered: o.answered.contains(v),
    granted: o.granted.contains(v),
    exited: o.exited.contains(v),
    confirmed: o.confirmed.contains(v),
    breached: o.breached.contains(v),
    breachedGlobally: o.breachedGlobally,
    outOfOrder: o.outOfOrder.contains(v),
    closed: o.closed,
  }

  /** What the observer records is of VMs it saw leased, but breaches. */
  pure def inv_HostPort(o: C_HostPort::PortObserverState, v: int): bool = and {
    o.breached.forall(w => w >= 0),
    o.outOfOrder.forall(w => w >= 0),
  }
}
