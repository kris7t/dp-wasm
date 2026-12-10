/**
 * The VMs of a job attempt: `JobVms` (packages/core/src/job/job-vms.ts),
 * one function per message it receives (`receive`). Of a job whose VMs
 * share one host, started with its first lease once the job has its turn,
 * without timers.
 */
module job_vms {
  import vm.* from "./vm"
  import messages.* from "./messages"

  // ---------------------------------------------------------------------
  // State

  /** `Outcome`: how a lease settled. */
  type Outcome = Pending | HandedOut | GivenUp | FailedLost | FailedStopped | FailedError

  /** `JobLease`. */
  type JobLease = {
    outcome: Outcome,
    exit: Exit,
    /** Asked of its host: it has a VM there. */
    requested: bool,
    /** It settled, and its VM, if it got one, ended. */
    gone: bool,
  }

  type Release = NotReleased | Releasing | Released | ReleaseFailed

  /** The job's turn to have hosts (`#turn`). */
  type Turn = TNone | TAsked | TGranted

  /** Its one host (`JobHost.state`); none before its first lease, or after its turn failed. */
  type HostState = NoHost | HostQueued | HostStarting | HostStarted | HostFailed

  /** `Cleanup`, once released. */
  type CleanupResult = NoCleanup | Clean | CleanupLost | CleanupFailed

  type Job = {
    /** By lease id; those below `nextLease` exist. */
    leases: int -> JobLease,
    nextLease: int,
    /** `#stopped`: no VM of the job may be used any more. */
    stopped: bool,
    /** `#lost` is not empty. */
    lost: bool,
    /** VMs that ended `unconfirmed`. */
    unconfirmed: int,
    closeCalled: bool,
    release: Release,
    cleanup: CleanupResult,
    turn: Turn,
    host: HostState,
    /** Leases waiting for the host to start, in order. */
    waiting: List[int],
  }

  /** Why the job stops (`StopReason`), if it does. */
  type Stop = NoStop | StopLost | StopUnconfirmed

  /** A step of the job: its state, and what it posts to the mailbox. */
  type JS = { j: Job, posts: List[Msg] }

  pure val noLease: JobLease = { outcome: Pending, exit: NoExit, requested: false, gone: false }

  /** A job that may lease `n` VMs. */
  pure def newJob(n: int): Job = {
    leases: 0.to(n - 1).mapBy(_ => noLease),
    nextLease: 0,
    stopped: false,
    lost: false,
    unconfirmed: 0,
    closeCalled: false,
    release: NotReleased,
    cleanup: NoCleanup,
    turn: TNone,
    host: NoHost,
    waiting: List(),
  }

  // ---------------------------------------------------------------------
  // Queries

  pure def leaseOf(j: Job, id: int): JobLease = j.leases.get(id)

  pure def ids(j: Job): List[int] = range(0, j.nextLease)

  /** `#drained`: every lease settled, and every VM ended. */
  pure def drained(j: Job): bool = ids(j).foldl(true, (acc, id) => acc and leaseOf(j, id).gone)

  /** Whether a VM is there: leased, and not ended. */
  pure def hasVms(j: Job): bool =
    ids(j).foldl(false, (acc, id) => acc or (leaseOf(j, id).requested and leaseOf(j, id).exit == NoExit))

  // ---------------------------------------------------------------------
  // Parts of a step

  pure def updLease(st: JS, id: int, f: JobLease => JobLease): JS =
    { ...st, j: { ...st.j, leases: st.j.leases.setBy(id, f) } }

  pure def toSession(st: JS, m: SMsg): JS = { ...st, posts: st.posts.append(ToSession(m)) }

  /** `#leaseDone`. */
  pure def leaseDone(st: JS, id: int): JS = {
    val l = leaseOf(st.j, id)
    if (l.gone or l.outcome == Pending or (l.requested and l.exit == NoExit)) st
    else updLease(st, id, x => { ...x, gone: true })
  }

  /** `#dispose`. */
  pure def dispose(st: JS, id: int): JS = {
    val l = leaseOf(st.j, id)
    if (l.requested and l.exit == NoExit) toSession(st, SDispose(id)) else st
  }

  pure def settleAs(st: JS, id: int, o: Outcome): JS = updLease(st, id, x => { ...x, outcome: o })

  /** Takes the lease off the host's waiting list. */
  pure def unwait(st: JS, id: int): JS = { ...st, j: { ...st.j, waiting: st.j.waiting.select(x => x != id) } }

  /** `#giveUp`: its VM, if it gets one, is disposed of. */
  pure def giveUp(st: JS, id: int): JS =
    if (leaseOf(st.j, id).outcome != Pending) st
    else {
      val st1 = settleAs(unwait(st, id), id, GivenUp)
      val st2 = if (leaseOf(st1.j, id).requested) toSession(st1, SGiveUp(id)) else st1
      leaseDone(dispose(st2, id), id)
    }

  /** `#fail`: its VM, if it got one, won't be handed out, and is disposed of. */
  pure def failLease(st: JS, id: int, o: Outcome): JS = leaseDone(dispose(settleAs(st, id, o), id), id)

  /** `#stop`: every lease still going is given up, then every VM disposed of. */
  pure def stop(st: JS): JS =
    if (st.j.stopped) st
    else {
      val st1 = { ...st, j: { ...st.j, stopped: true } }
      val st2 = ids(st1.j).foldl(st1, (x, id) => giveUp(x, id))
      ids(st2.j).foldl(st2, (x, id) => dispose(x, id))
    }

  pure def lose(st: JS): JS = stop({ ...st, j: { ...st.j, lost: true } })

  /** `#stopFor`. */
  pure def stopFor(st: JS, reason: Stop): JS = match reason {
    | NoStop => st
    | StopLost => lose(st)
    | StopUnconfirmed => stop(st)
  }

  /** `#leaseFailed`: the lease, and why the job stops, if it does. */
  pure def leaseFailed(st: JS, id: int, f: Failure): (JS, Stop) =
    if (leaseOf(st.j, id).outcome != Pending) (st, NoStop)
    else match f {
      // Only when the job gave it up, which it settled then.
      | FGivenUp => (st, NoStop)
      | FLost => (failLease(st, id, FailedLost), StopLost)
      | FStopped => (failLease(st, id, FailedStopped), NoStop)
      | FRefused => (failLease(st, id, FailedError), NoStop)
    }

  /** `#exited`: the VM's end, and why the job stops, if it does. */
  pure def exited(st: JS, id: int, r: Reason): (JS, Stop) =
    if (leaseOf(st.j, id).exit != NoExit) (st, NoStop)
    else {
      val st1 = leaseDone(updLease(st, id, x => { ...x, exit: Ended(r) }), id)
      if (r == HostLost) (st1, StopLost)
      else if (r == Unconfirmed) ({ ...st1, j: { ...st1.j, unconfirmed: st1.j.unconfirmed + 1 } }, StopUnconfirmed)
      else (st1, NoStop)
    }

  /**
   * `#releaseIfDrained`: the shell then gives up waiting for the turn, and
   * stops the host on purpose (`PoolJob.release`): a started one at once, one
   * still starting as it starts.
   */
  pure def releaseIfDrained(st: JS): JS =
    if (st.j.closeCalled and st.j.release == NotReleased and drained(st.j)) {
      val st1 = { ...st, j: { ...st.j, release: Releasing } }
      if (st1.j.host == HostStarted) toSession(st1, SStop) else st1
    } else st

  /** `#request`: asks the host for the lease's VM. */
  pure def requestVm(st: JS, id: int): JS =
    toSession(updLease(st, id, x => { ...x, requested: true }), SLease(id))

  /** `#startHost`: once the job has its turn, which it asks for with its first host. */
  pure def startHost(st: JS): JS =
    if (st.j.turn == TGranted) { ...st, j: { ...st.j, host: HostStarting } }
    else { ...st, j: { ...st.j, host: HostQueued, turn: if (st.j.turn == TNone) TAsked else st.j.turn } }

  /** `#assign`: asked for once the host started; one that didn't start fails it. */
  pure def assignHost(st: JS, id: int): JS = match st.j.host {
    | HostStarted => requestVm(st, id)
    | HostFailed => failLease(st, id, FailedError)
    | _ => { ...st, j: { ...st.j, waiting: st.j.waiting.append(id) } }
  }

  // ---------------------------------------------------------------------
  // Messages

  /**
   * `#lease`: given the job's host, started with its first lease; once the
   * job stopped, it gets no host, but one started still creates its VM, which
   * is then disposed of.
   */
  pure def jLease(st: JS, id: int): JS = {
    val st0 = updLease({ ...st, j: { ...st.j, nextLease: id + 1 } }, id, _ => noLease)
    if (st0.j.host == NoHost and st0.j.stopped) giveUp(st0, id)
    else {
      val st1 = assignHost(if (st0.j.host == NoHost) startHost(st0) else st0, id)
      if (st1.j.stopped) giveUp(st1, id) else st1
    }
  }

  /** `#turnGranted`, `#turnFailed`: one that fails fails the leases waiting, and a later lease asks again. */
  pure def jTurn(st: JS, granted: bool): JS =
    if (st.j.turn != TAsked) st
    else if (granted)
      { ...st, j: { ...st.j, turn: TGranted, host: if (st.j.host == HostQueued) HostStarting else st.j.host } }
    else {
      val waiting = st.j.waiting
      val st1 = { ...st, j: { ...st.j, turn: TNone, host: if (st.j.host == HostQueued) NoHost else st.j.host, waiting: List() } }
      waiting.foldl(st1, (x, id) => failLease(x, id, FailedError))
    }

  /** `#hostStarted`, `#hostFailed`. */
  pure def jHostStarted(st: JS, started: bool): JS =
    if (st.j.host != HostStarting) st
    else {
      val waiting = st.j.waiting
      val st1 = { ...st, j: { ...st.j, host: if (started) HostStarted else HostFailed, waiting: List() } }
      waiting.foldl(st1, (x, id) => if (started) requestVm(x, id) else failLease(x, id, FailedError))
    }

  pure def jLeased(st: JS, id: int): JS =
    if (leaseOf(st.j, id).outcome != Pending) st
    else leaseDone(settleAs(st, id, HandedOut), id)

  /** `#released`: what the job's `Cleanup` is. */
  pure def jReleased(st: JS, ok: bool): JS =
    if (st.j.release != Releasing) st
    else {
      val cleanup =
        if (st.j.unconfirmed > 0 or not(ok)) CleanupFailed
        else if (st.j.lost) CleanupLost
        else Clean
      { ...st, j: { ...st.j, release: if (ok) Released else ReleaseFailed, cleanup: cleanup } }
    }

  /** `#rejected`: each is taken in, then the job stops if one is reason to. */
  pure def jRejected(st: JS, rejections: List[Rejection]): JS = {
    val start = { st: st, reasons: List() }
    val done = rejections.foldl(start, (acc, r) => {
      val taken = match r {
        | RFailed(f) => leaseFailed(acc.st, f.id, f.failure)
        | RExited(e) => exited(acc.st, e.id, e.reason)
      }
      { st: taken._1, reasons: acc.reasons.append(taken._2) }
    })
    done.reasons.foldl(done.st, (x, reason) => stopFor(x, reason))
  }

  /** `receive`, which releases once closing and drained. */
  pure def jobReceive(st: JS, m: JMsg): JS = releaseIfDrained(match m {
    | JLease(id) => jLease(st, id)
    | JGiveUp(id) => giveUp(st, id)
    | JDispose(id) => dispose(st, id)
    | JClose => stop({ ...st, j: { ...st.j, closeCalled: true } })
    | JLeased(id) => jLeased(st, id)
    | JLeaseFailed(f) =>
      val r = leaseFailed(st, f.id, f.failure)
      stopFor(r._1, r._2)
    | JExited(e) =>
      val r = exited(st, e.id, e.reason)
      stopFor(r._1, r._2)
    | JRejected(rejections) => jRejected(st, rejections)
    | JHostLost => lose(st)
    | JReleased(ok) => jReleased(st, ok)
    | JTurn(granted) => jTurn(st, granted)
    | JHostStarted(started) => jHostStarted(st, started)
  })
}
