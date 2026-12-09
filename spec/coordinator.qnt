/**
 * The coordinator's side of leasing VMs from one host process, for one job
 * attempt:
 * - `Leases` (packages/core/src/job/leases.ts): the job's leases, why they
 *   stopped, and `close()` with its `Cleanup`;
 * - `VmScope` (packages/core/src/owner.ts): each lease, given up when its
 *   own signal or the scope's aborts; the VMs adopted;
 * - `RemoteVmProvider` and `RemoteVm` (packages/core/src/remote/client.ts):
 *   VM ids, the channel's ending (lost or stopped), what each VM's end is;
 * - its `RpcPeer` (see `rpc`);
 * - what `HostProcess` and `HostedVm` (packages/node/src/host.ts,
 *   hosted-vm.ts) do to the channel: stop it after the job (`kill()`), and
 *   kill it with a reason when a bound runs out (dispose bound, heartbeat).
 *
 * Each step below is one macrotask of the event loop with all the
 * microtasks it queues (see `settle`), and returns the messages it sends.
 */
module coordinator {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import rpc.* from "./rpc"

  // ---------------------------------------------------------------------
  // State

  /**
   * How a lease settled in `VmScope`: handed out, given up (its signal or
   * the scope's aborted first), or failed with the provider's error: its
   * host lost (`HostLostError`), stopped, or the host's own error.
   */
  type Outcome = Pending | HandedOut | GivenUp | FailedLost | FailedStopped | FailedError

  /** `RemoteVmProvider.#ending`: the first recorded wins. */
  type Ending = NoEnding | Lost | Stopped

  /** The release `Leases.close()` runs once drained (`PoolJob.close`). */
  type Release = NotReleased | Releasing | Released | ReleaseFailed

  /** `Cleanup`, once `close()` resolved. */
  type CleanupResult = NoCleanup | Clean | CleanupLost | CleanupFailed

  /** A request waiting for its reply. */
  type Req = LeaseReq(int) | DisposeReq(int)

  /** One lease of the job, with its `RemoteVm`. */
  type CLease = {
    started: bool,
    /** Its own signal aborted (job deadline, test closed). */
    givenUp: bool,
    outcome: Outcome,
    /** `RemoteVm.#exit`; a VM is in `RemoteVmProvider.#vms` until it has one. */
    exit: Exit,
    /** `RemoteVm.#disposing`. */
    disposing: bool,
  }

  type Coord = {
    /** By VM id, which `RemoteVmProvider` picks in order. */
    leases: int -> CLease,
    nextId: int,
    peer: Peer[Req],
    ending: Ending,
    /** The scope's signal aborted (`Leases` stopped, or `close()`). */
    scopeClosed: bool,
    /** `Leases.#lost` is not empty. */
    lost: bool,
    /** VMs that ended `unconfirmed`. */
    unconfirmed: int,
    closeCalled: bool,
    release: Release,
    cleanup: CleanupResult,
  }

  /** The coordinator, with the messages its step sends. */
  type CS = { c: Coord, out: List[C2H] }

  pure val noLease: CLease =
    { started: false, givenUp: false, outcome: Pending, exit: NoExit, disposing: false }

  /** A job that may lease `n` VMs. */
  pure def newCoord(n: int): Coord = {
    leases: 0.to(n - 1).mapBy(_ => noLease),
    nextId: 0,
    peer: newPeer,
    ending: NoEnding,
    scopeClosed: false,
    lost: false,
    unconfirmed: 0,
    closeCalled: false,
    release: NotReleased,
    cleanup: NoCleanup,
  }

  // ---------------------------------------------------------------------
  // Queries

  /** The VM ids, in the order they are leased. */
  pure def ids(c: Coord): List[int] = range(0, c.leases.keys().size())

  pure def leaseOf(c: Coord, id: int): CLease = c.leases.get(id)

  pure def isExited(l: CLease): bool = isEnded(l.exit)

  /** `RemoteVmProvider.closedExit`: how VMs end once the channel closed. */
  pure def closedExit(c: Coord): Reason = if (c.ending == Stopped) Disposed else HostLost

  /** `Leases` stops on these: `#lose`, or `#ended` with `unconfirmed`. */
  pure def stopsJob(c: Coord): bool = c.lost or c.unconfirmed > 0

  /** Every lease settled, and every VM ended: `VmScope.drained()` resolves. */
  pure def drained(c: Coord): bool =
    c.leases.keys().forall(id => {
      val l = leaseOf(c, id)
      not(l.started) or (l.outcome != Pending and isExited(l))
    })

  /** Whether a VM is there: leased, and not ended. */
  pure def hasVms(c: Coord): bool =
    c.leases.keys().exists(id => leaseOf(c, id).started and not(isExited(leaseOf(c, id))))

  // ---------------------------------------------------------------------
  // Parts of a step

  pure def updLease(c: Coord, id: int, f: CLease => CLease): Coord =
    { ...c, leases: c.leases.setBy(id, f) }

  /** `RemoteVmProvider.lose`/`stop`: the first recorded wins. */
  pure def record(c: Coord, e: Ending): Coord =
    if (c.ending == NoEnding) { ...c, ending: e } else c

  pure def shut(c: Coord): Coord = { ...c, peer: closeChannel(c.peer) }

  /**
   * `RemoteVm.markExited`, and the `#ended` that `Leases` runs for it (its
   * closing of the scope is left to `settle`).
   */
  pure def markExited(c: Coord, id: int, r: Reason): Coord =
    if (isExited(leaseOf(c, id))) c
    else {
      val c1 = updLease(c, id, x => { ...x, exit: Ended(r) })
      if (r == HostLost) { ...c1, lost: true }
      else if (r == Unconfirmed) { ...c1, unconfirmed: c1.unconfirmed + 1 }
      else c1
    }

  /** Sends `msg` as the request `req` (see `rpc::request`). */
  pure def send(s: CS, req: Req, msg: C2H): CS = {
    val r = request(s.c.peer, req)
    { c: { ...s.c, peer: r._1 }, out: if (r._2) s.out.append(msg) else s.out }
  }

  /** `RemoteVm.dispose`. */
  pure def disposeVm(s: CS, id: int): CS = {
    val l = leaseOf(s.c, id)
    if (not(l.started) or isExited(l) or l.disposing) s
    else send({ ...s, c: updLease(s.c, id, x => { ...x, disposing: true }) }, DisposeReq(id), Dispose(id))
  }

  /**
   * The handlers of requests that failed with `RpcClosedError`, in the order
   * they were sent (by VM id: each VM's lease before its `dispose`).
   */
  pure def runRejections(s: CS): CS =
    ids(s.c).foldl(s, (s0, id) => {
      val lease = takeRejected(s0.c.peer, LeaseReq(id))
      val s1 =
        if (lease._2 and leaseOf(s0.c, id).outcome == Pending) {
          // `RemoteVmProvider.lease`: lost, or stopped; then `VmScope`
          // disposes of the VM, which won't be handed out.
          val isLost = closedExit(s0.c) == HostLost
          val c1 = updLease({ ...s0.c, peer: lease._1, lost: s0.c.lost or isLost }, id,
            x => { ...x, outcome: if (isLost) FailedLost else FailedStopped })
          disposeVm({ ...s0, c: c1 }, id)
        } else { ...s0, c: { ...s0.c, peer: lease._1 } }
      // A failed `dispose`: the VM ended as the channel did.
      val dispose = takeRejected(s1.c.peer, DisposeReq(id))
      val c2 = { ...s1.c, peer: dispose._1 }
      { ...s1, c: if (dispose._2) markExited(c2, id, closedExit(c2)) else c2 }
    })

  /**
   * `VmScope.close`: its signal aborts, so every lease still pending is
   * given up and its VM disposed of; then every VM not ended is disposed of.
   */
  pure def closeScope(s: CS): CS =
    if (s.c.scopeClosed) s
    else {
      val s1 = { ...s, c: { ...s.c, scopeClosed: true } }
      val s2 = ids(s1.c).foldl(s1, (s0, id) => {
        val l = leaseOf(s0.c, id)
        if (l.started and l.outcome == Pending)
          disposeVm({ ...s0, c: updLease(s0.c, id, x => { ...x, outcome: GivenUp }) }, id)
        else s0
      })
      ids(s2.c).foldl(s2, (s0, id) => disposeVm(s0, id))
    }

  /**
   * The microtasks that a macrotask queued: handlers of failed requests, and
   * `Leases` closing the scope once it stops. Each round can only queue
   * what the next handles; two rounds reach a fixed point, which the
   * invariant `settled` checks.
   */
  pure def settle(s: CS): CS = {
    val s1 = runRejections(s)
    val s2 = if (stopsJob(s1.c)) closeScope(s1) else s1
    val s3 = runRejections(s2)
    releaseIfDrained(if (stopsJob(s3.c)) closeScope(s3) else s3)
  }

  /**
   * Once `close()` was called and the scope drained, it releases at once:
   * `PoolJob` stops the host process on purpose (`HostProcess.kill()`:
   * `stop`, then the channel closes). Nothing it does queues a handler.
   */
  pure def releaseIfDrained(s: CS): CS =
    if (s.c.closeCalled and s.c.release == NotReleased and drained(s.c))
      { ...s, c: shut({ ...record(s.c, Stopped), release: Releasing }) }
    else s

  /**
   * `RemoteVmProvider.lose` reports the host lost (`onHostLost`) once its
   * caller has closed the channel, before the handlers of the requests that
   * failed: `Leases` stops at once. Nothing if it was stopped on purpose.
   */
  pure def reportLoss(s: CS): CS =
    if (s.c.ending == Lost) closeScope({ ...s, c: { ...s.c, lost: true } }) else s

  /** The host is in breach of the protocol: lost, and the peer closed. */
  pure def breachOf(c: Coord): Coord =
    { ...record(c, Lost), peer: stopPeer(closeChannel(c.peer)) }

  /** The handlers of a message from the host. */
  pure def receive(c: Coord, m: H2C): CS = {
    val s: CS = { c: c, out: List() }
    match m {
      | LeaseOk(id) =>
        val a = answer(c.peer, LeaseReq(id))
        val c1 = { ...c, peer: a._1 }
        // Still pending: its signal didn't abort (that would have settled it).
        if (a._2 and leaseOf(c1, id).outcome == Pending)
          { ...s, c: updLease(c1, id, x => { ...x, outcome: HandedOut }) }
        else { ...s, c: c1 }
      | LeaseErr(id) =>
        val a = answer(c.peer, LeaseReq(id))
        val c1 = { ...c, peer: a._1 }
        if (a._2 and leaseOf(c1, id).outcome == Pending)
          disposeVm({ ...s, c: updLease(c1, id, x => { ...x, outcome: FailedError }) }, id)
        else { ...s, c: c1 }
      | DisposeOk(id) =>
        val a = answer(c.peer, DisposeReq(id))
        val c1 = { ...c, peer: a._1 }
        { ...s, c: if (a._2) markExited(c1, id, Disposed) else c1 }
      | DisposeErr(id) =>
        val a = answer(c.peer, DisposeReq(id))
        val c1 = { ...c, peer: a._1 }
        { ...s, c: if (a._2) markExited(c1, id, Unconfirmed) else c1 }
      | Exited(e) =>
        // One that ended already may be reported again.
        if (e.id < c.nextId) { ...s, c: markExited(c, e.id, e.reason) }
        else { ...s, c: breachOf(c) }
      | ExitedInvalid(id) =>
        val c1 = if (id < c.nextId) markExited(c, id, Unconfirmed) else c
        { ...s, c: breachOf(c1) }
      | Garbage => s
      | Request => { ...s, c: breachOf(c) }
      | Oversized => s // see `receiveMessage`
    }
  }

  // ---------------------------------------------------------------------
  // What every step keeps, from `before` to `after`

  /** No VM is handed out once its lease was given up or the scope closed. */
  pure def handsOutOnlyIfWanted(before: Coord, after: Coord): bool =
    before.leases.keys().forall(id => {
      val l = leaseOf(before, id)
      (leaseOf(after, id).outcome == HandedOut and l.outcome != HandedOut) implies
        not(l.givenUp or before.scopeClosed)
    })

  /** The first recorded ending of the channel stands. */
  pure def endingStands(before: Coord, after: Coord): bool =
    before.ending != NoEnding implies after.ending == before.ending

  /** A VM's end, and a lease's outcome, are decided once. */
  pure def decidedOnce(before: Coord, after: Coord): bool =
    before.leases.keys().forall(id => {
      val b = leaseOf(before, id)
      val a = leaseOf(after, id)
      (isExited(b) implies a.exit == b.exit) and (b.outcome != Pending implies a.outcome == b.outcome)
    })

  pure def stepKeeps(before: Coord, after: Coord): bool =
    handsOutOnlyIfWanted(before, after) and endingStands(before, after) and decidedOnce(before, after)

  // ---------------------------------------------------------------------
  // Steps

  /**
   * `Leases.lease`: `RemoteVmProvider.lease` picks the id, creates the VM
   * (ended already if the peer is closed), asks for it, and has it adopted
   * at once: disposed of if the lease's signal aborted, which `abortable`
   * then gives up.
   */
  pure def leaseVm(c: Coord): CS = {
    val id = c.nextId
    val aborted = c.scopeClosed
    val c0 = { ...c, nextId: id + 1, leases: c.leases.set(id, { ...noLease, started: true }) }
    val c1 = if (c0.peer.peerClosed) markExited(c0, id, closedExit(c0)) else c0
    val s1 = send({ c: c1, out: List() }, LeaseReq(id), Lease(id))
    val s2 =
      if (aborted) disposeVm({ ...s1, c: updLease(s1.c, id, x => { ...x, outcome: GivenUp }) }, id)
      else s1
    settle(s2)
  }

  /** A lease's own signal aborts (job deadline, test closed): given up, its VM disposed of. */
  pure def giveUp(c: Coord, id: int): CS =
    settle(disposeVm({ c: updLease(c, id, x => { ...x, givenUp: true, outcome: GivenUp }), out: List() }, id))

  /** The job disposes of a VM it was handed. */
  pure def disposeHandedOut(c: Coord, id: int): CS = settle(disposeVm({ c: c, out: List() }, id))

  /** `Leases.close()`: the scope closes; it releases once drained (see `settle`). */
  pure def closeLeases(c: Coord): CS = settle(closeScope({ c: { ...c, closeCalled: true }, out: List() }))

  /**
   * The release fulfils (`ok`) or rejects (its teardown couldn't be
   * confirmed); `close()` resolves with the job's `Cleanup`.
   */
  pure def finishRelease(c: Coord, ok: bool): CS = {
    val cleanup =
      if (c.unconfirmed > 0 or not(ok)) CleanupFailed
      else if (c.lost) CleanupLost
      else Clean
    settle({ c: { ...c, release: if (ok) Released else ReleaseFailed, cleanup: cleanup }, out: List() })
  }

  /**
   * A message from the host arrives. One over the bound ends the channel at
   * once (`streamChannel`'s `invalid`), running its close handlers.
   */
  pure def receiveMessage(c: Coord, m: H2C): CS =
    if (m == Oversized) channelEnded(record(c, Lost))
    else if (c.ending == NoEnding) settle(reportLoss(receive(c, m)))
    else settle(receive(c, m))

  /**
   * The host closed its end, and all it sent was read: this end closes. If
   * its process `exited`, `HostProcess` learned of that first, and records
   * it as lost.
   */
  pure def channelEof(c: Coord, exited: bool): CS =
    if (exited and c.ending == NoEnding) settle(reportLoss({ c: shut(record(c, Lost)), out: List() }))
    else settle({ c: shut(c), out: List() })

  /**
   * The channel's close handlers: the peer stops, and `RemoteVmProvider`
   * records the host as lost unless it had decided why, and ends every VM
   * still there; if the host was lost, it says so (`onHostLost`), VMs or
   * not, and `Leases` stops at once, before the handlers of failed requests
   * run.
   */
  pure def channelEnded(c: Coord): CS = {
    val c1 = record({ ...c, peer: endChannel(c.peer) }, Lost)
    val c2 = ids(c1).foldl(c1, (c0, id) =>
      if (leaseOf(c0, id).started) markExited(c0, id, closedExit(c0)) else c0)
    val s: CS = { c: c2, out: List() }
    settle(if (c2.ending == Lost) closeScope({ ...s, c: { ...c2, lost: true } }) else s)
  }

  /**
   * The host is stopped on purpose while the job runs: the pool closes (e.g.
   * on Ctrl+C) and disposes of its host processes (`HostProcess.dispose`).
   */
  pure def stopHost(c: Coord): CS = settle({ c: shut(record(c, Stopped)), out: List() })

  /**
   * A bound runs out (a disposed VM not stopping in time, the heartbeat):
   * `HostProcess.kill(reason)`.
   */
  pure def killHost(c: Coord): CS =
    if (c.ending == NoEnding) settle(reportLoss({ c: shut(record(c, Lost)), out: List() }))
    else settle({ c: shut(c), out: List() })
}
