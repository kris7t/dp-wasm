/**
 * An honest host process: its `HostServer`
 * (packages/core/src/remote/server.ts), whose shell `serveHost` boots VMs
 * with runtime adapters, in packages/node/src/host-process.ts. Its VMs may still
 * crash, time out or exceed their output limit, as the code they run makes
 * them. It is timely: its VMs' threads stop within its own bound.
 *
 * Each step below is one macrotask with its microtasks, and returns the
 * messages it sends.
 */
module host {
  import vm.* from "./vm"
  import wire.* from "./wire"

  // ---------------------------------------------------------------------
  // State

  /** A lease being served: not asked for, booting, resolved, or rejected. */
  type HPhase = HNone | HPending | HResolved | HRejected

  type HVm = HNoVm | HBooting | HRunning | HStopping | HEnded(Reason)

  /** A `Served` record, with its VM. */
  type HRec = {
    phase: HPhase,
    vm: HVm,
    /** Its signal aborted: given up by a `dispose`, or the channel closed. */
    aborted: bool,
    /** A `dispose` request waits for it to be done. */
    disposeWaiting: bool,
    /** Done, and gone from `served`. */
    removed: bool,
    /** Ghost: its exit was reported. */
    sentExit: bool,
    /** Ghost: a dispose or lease failure was confirmed before its exit was reported. */
    confirmedEarly: bool,
  }

  type Host = {
    /** By VM id. */
    recs: int -> HRec,
    lastId: int,
    /** The host process exited, once the channel closed. */
    exited: bool,
  }

  /** The host, with the messages its step sends. */
  type HS = { h: Host, out: List[H2C] }

  pure val noRec: HRec = {
    phase: HNone,
    vm: HNoVm,
    aborted: false,
    disposeWaiting: false,
    removed: false,
    sentExit: false,
    confirmedEarly: false,
  }

  /** A host serving up to `n` VMs. */
  pure def newHost(n: int): Host = { recs: 0.to(n - 1).mapBy(_ => noRec), lastId: -1, exited: false }

  // ---------------------------------------------------------------------
  // Queries

  pure def recOf(h: Host, id: int): HRec = h.recs.get(id)

  pure def vmEnded(v: HVm): bool = match v { | HEnded(_) => true | _ => false }

  /** Whether the VM exists, and hasn't ended. */
  pure def vmLive(v: HVm): bool = v == HBooting or v == HRunning or v == HStopping

  /** Whether the host has nothing to do but wait (its VMs may still end by themselves). */
  pure def idle(h: Host): bool =
    h.recs.keys().forall(id => {
      val r = recOf(h, id)
      r.phase != HPending and r.vm != HBooting and r.vm != HStopping
    })

  // ---------------------------------------------------------------------
  // Parts of a step

  pure def emit(s: HS, m: H2C): HS = { ...s, out: s.out.append(m) }

  pure def updRec(s: HS, id: int, f: HRec => HRec): HS =
    { ...s, h: { ...s.h, recs: s.h.recs.setBy(id, f) } }

  /** `Vm.dispose` on a VM of the host. */
  pure def stopVm(v: HVm): HVm = if (v == HBooting or v == HRunning) HStopping else v

  /** Sends `m`, which confirms something about VM `id`; `early` if before its exit was reported. */
  pure def confirm(s: HS, id: int, m: H2C, early: bool): HS =
    updRec(emit(s, m), id, x => { ...x, confirmedEarly: x.confirmedEarly or early })

  /**
   * A record is done once its lease settled and its VM, if any, ended and
   * was reported: it leaves `served`, and the replies waiting for that go
   * out, the `dispose` first (it waited first).
   */
  pure def settleRec(s: HS, id: int): HS = {
    val r = recOf(s.h, id)
    val done = (r.phase == HResolved or r.phase == HRejected) and not(r.removed) and
      (r.vm == HNoVm or vmEnded(r.vm))
    if (not(done)) s
    else {
      val early = r.vm != HNoVm and not(r.sentExit)
      val s1 = updRec(s, id, x => { ...x, removed: true })
      val s2 = if (r.disposeWaiting) confirm(s1, id, DisposeOk(id), early) else s1
      if (r.phase == HRejected) confirm(s2, id, LeaseErr(id), early) else s2
    }
  }

  // ---------------------------------------------------------------------
  // Steps

  /** A request from the coordinator arrives. */
  pure def serve(h: Host, m: C2H): HS = {
    val s: HS = { h: h, out: List() }
    match m {
      | Lease(id) =>
        if (id <= h.lastId) emit(s, LeaseErr(id))
        else updRec({ ...s, h: { ...h, lastId: id } }, id, x => { ...x, phase: HPending })
      | Dispose(id) =>
        val r = recOf(h, id)
        if (id > h.lastId) emit(s, DisposeErr(id))
        else if (r.phase != HNone and not(r.removed))
          updRec(s, id, x => { ...x, aborted: true, vm: stopVm(x.vm), disposeWaiting: true })
        else emit(s, DisposeOk(id))
    }
  }

  /** The adapter creates the VM, which is adopted, and disposed of if given up. */
  pure def createVm(h: Host, id: int): HS =
    updRec({ h: h, out: List() }, id, x => { ...x, vm: if (x.aborted) HStopping else HBooting })

  /** The VM booted: the lease resolves, and its reply goes out. */
  pure def bootOk(h: Host, id: int): HS = {
    val s = updRec({ h: h, out: List() }, id,
      x => { ...x, phase: HResolved, vm: if (x.vm == HBooting) HRunning else x.vm })
    settleRec(emit(s, LeaseOk(id)), id)
  }

  /**
   * The lease rejects (no VM could be created, or it was disposed of or
   * crashed while booting): its VM is disposed of, and the failure replied
   * once it ended and that was reported.
   */
  pure def bootReject(h: Host, id: int): HS =
    settleRec(updRec({ h: h, out: List() }, id, x => { ...x, phase: HRejected, vm: stopVm(x.vm) }), id)

  /** The VM exits with `reason`, which is reported. */
  pure def vmExit(h: Host, id: int, reason: Reason): HS = {
    val s = updRec({ h: h, out: List() }, id, x => { ...x, vm: HEnded(reason), sentExit: true })
    settleRec(emit(s, Exited({ id: id, reason: reason })), id)
  }

  // ---------------------------------------------------------------------
  // As a component of the system (see spec/system.json)

  /** Whether it still runs: it reads, and its VMs do things. */
  pure def running(h: Host): bool = not(h.exited)

  /** What the host does by itself: its VM adapter, and its VMs. */
  type HostEvent = CreateVm(int) | SettleLease(int) | VmEnds({ id: int, reason: Reason }) | VmStopped(int)

  pure def hostEvents(n: int): Set[HostEvent] = {
    val ids = 0.to(n - 1)
    ids.map(id => CreateVm(id))
      .union(ids.map(id => SettleLease(id)))
      .union(tuples(ids, OWN_ENDS).map(((id, reason)) => VmEnds({ id: id, reason: reason })))
      .union(ids.map(id => VmStopped(id)))
  }

  /** A step of the host as a component: its next state, and the frames it sends. */
  type HostResult = { h: Host, out: List[FromHostFrame] }

  pure def framed(s: HS): HostResult = { h: s.h, out: s.out.foldl(List(), (l, m) => l.append(FromHostMsg(m))) }

  /** It reads a frame: a request, or the end of the stream, on which it exits, which ends its own. */
  pure def hostReceive(h: Host, f: ToHostFrame): HostResult = match f {
    | ToHostMsg(m) => framed(serve(h, m))
    | ToHostEnd => { h: hostEof(h).h, out: List(FromHostEnd) }
  }

  /** The steps `e` may take now: none if it can't happen. */
  pure def onEvent(h: Host, e: HostEvent): Set[HostResult] = match e {
    | CreateVm(id) =>
      if (recOf(h, id).phase == HPending and recOf(h, id).vm == HNoVm) Set(framed(createVm(h, id))) else Set()
    // The VM booted, or the lease rejects.
    | SettleLease(id) =>
      if (recOf(h, id).phase != HPending) Set()
      else if (recOf(h, id).vm == HBooting or recOf(h, id).vm == HStopping)
        Set(framed(bootOk(h, id)), framed(bootReject(h, id)))
      else Set(framed(bootReject(h, id)))
    // A VM ends by itself.
    | VmEnds(x) => if (vmLive(recOf(h, x.id).vm)) Set(framed(vmExit(h, x.id, x.reason))) else Set()
    // A disposed VM's threads stopped.
    | VmStopped(id) => if (recOf(h, id).vm == HStopping) Set(framed(vmExit(h, id, Disposed))) else Set()
  }

  /** It is timely: it creates and boots VMs, and stops those it disposes of. A VM's own end is up to the code it runs. */
  pure def eventFair(e: HostEvent): bool = match e { | VmEnds(_) => false | _ => true }

  /**
   * The channel closed: every lease is given up, every VM disposed of, and
   * the process exits (`serveHost`'s `onClosed`), which ends
   * them all; nothing more is sent.
   */
  pure def hostEof(h: Host): HS = {
    val recs = h.recs.keys().mapBy(id => {
      val r = recOf(h, id)
      { ...r, aborted: true, vm: if (vmLive(r.vm)) HEnded(Disposed) else r.vm }
    })
    { h: { ...h, recs: recs, exited: true }, out: List() }
  }
}
