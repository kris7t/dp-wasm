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
  import messages.* from "./messages"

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
  // As a component indexed by lease (see "Reducing over leases" in
  // docs/formal-verification.md): its shared state, and an entry (`HRec`)
  // per VM. Each step reuses the functions above, on a host that holds the
  // one VM the step is about, named 0; the framework tags what it sends.

  type HostShared = { exited: bool }

  pure val hostSharedInit: HostShared = { exited: false }

  /** Whether it still runs: it reads, and its VMs do things. */
  pure def running(g: HostShared): bool = not(g.exited)

  /** A step about a VM: the shared state, its entry, and what it sends about it, and globally. */
  type HostAbout = {
    g: HostShared,
    e: HRec,
    out_replies: List[FromHostP],
    glob_replies: List[FromHostP],
    out_exit: List[ProcessEvent],
    glob_exit: List[ProcessEvent],
  }

  /** The host holding VM 0 only, with `rec` as its record. */
  pure def single(g: HostShared, rec: HRec): Host =
    { recs: Map(0 -> rec), lastId: if (rec.phase == HNone) -1 else 0, exited: g.exited }

  pure def about(s: HS): HostAbout = {
    g: { exited: s.h.exited },
    e: s.h.recs.get(0),
    out_replies: s.out.foldl(List(), (l, m) => l.append(vmPayload(m))),
    glob_replies: List(),
    out_exit: List(),
    glob_exit: List(),
  }

  /** It reads a request about a VM: a reused id is refused, one never leased can't be disposed of. */
  pure def hostAbout(g: HostShared, e: HRec, m: ToHostP): HostAbout = match m {
    | VmLease => about(serve(single(g, e), Lease(0)))
    | VmDispose => about(serve(single(g, e), Dispose(0)))
    | CoordinatorEnd => about({ h: single(g, e), out: List() })
  }

  /** A global step's part for one VM: its entry, an effect (none here), and what it sends about it. */
  type HostEach = { e: HRec, f: bool, out_replies: List[FromHostP], out_exit: List[ProcessEvent] }

  /** A global step's end: the shared state, and what it sends globally. */
  type HostAfter = { g: HostShared, glob_replies: List[FromHostP], glob_exit: List[ProcessEvent] }

  /** The end of the coordinator's stream: each VM is disposed of (`hostEof`). */
  pure def hostEach(g: HostShared, e: HRec, m: ToHostP): HostEach =
    { e: hostEof(single(g, e)).h.recs.get(0), f: false, out_replies: List(), out_exit: List() }

  /** Then the process exits, which ends its stream, and the pool hears of it. */
  pure def hostAfter(g: HostShared, m: ToHostP, f: bool): HostAfter =
    { g: { exited: true }, glob_replies: List(HostEnd), glob_exit: List(PExited) }

  /** What a VM's adapter and the VM itself do. */
  type VmEvent = CreateVm | SettleLease | VmEnds(Reason) | VmStopped

  pure val VM_EVENTS: Set[VmEvent] =
    Set(CreateVm, SettleLease, VmStopped).union(OWN_ENDS.map(r => VmEnds(r)))

  /** The steps `v` may take now on a VM: none if it can't happen. */
  pure def vmEvent(g: HostShared, e: HRec, v: VmEvent): Set[HostAbout] = {
    val h = single(g, e)
    match v {
      | CreateVm => if (e.phase == HPending and e.vm == HNoVm) Set(about(createVm(h, 0))) else Set()
      // The VM booted, or the lease rejects.
      | SettleLease =>
        if (e.phase != HPending) Set()
        else if (e.vm == HBooting or e.vm == HStopping) Set(about(bootOk(h, 0)), about(bootReject(h, 0)))
        else Set(about(bootReject(h, 0)))
      // A VM ends by itself.
      | VmEnds(r) => if (vmLive(e.vm)) Set(about(vmExit(h, 0, r))) else Set()
      // A disposed VM's threads stopped.
      | VmStopped => if (e.vm == HStopping) Set(about(vmExit(h, 0, Disposed))) else Set()
    }
  }

  /** It is timely: it creates and boots VMs, and stops those it disposes of. A VM's own end is up to the code it runs. */
  pure def vmEventFair(v: VmEvent): bool = match v { | VmEnds(_) => false | _ => true }

  /** Every record a VM may have (the entries' universe). */
  pure val ALL_RECS: Set[HRec] = {
    val vms = Set(HNoVm, HBooting, HRunning, HStopping).union(REASONS.map(r => HEnded(r)))
    val bools = Set(false, true)
    tuples(Set(HNone, HPending, HResolved, HRejected), vms, bools, bools)
      .map(((phase, vm, aborted, waiting)) => (phase, vm, aborted, waiting))
      .map(((phase, vm, aborted, waiting)) => tuples(bools, bools, bools).map(((removed, sentExit, early)) => {
        phase: phase,
        vm: vm,
        aborted: aborted,
        disposeWaiting: waiting,
        removed: removed,
        sentExit: sentExit,
        confirmedEarly: early,
      }))
      .flatten()
  }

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
