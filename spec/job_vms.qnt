/**
 * The VMs of a job attempt: `JobVms` (packages/core/src/job/job-vms.ts),
 * one function per message it receives (`receive`). Of a job whose VMs
 * share one host, started before its first lease (`prepare`), without
 * timers.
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

  /** `#giveUp`: its VM, if it gets one, is disposed of. */
  pure def giveUp(st: JS, id: int): JS =
    if (leaseOf(st.j, id).outcome != Pending) st
    else {
      val st1 = settleAs(st, id, GivenUp)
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

  /** `#releaseIfDrained`: the shell then stops the host on purpose (`PoolJob.release`). */
  pure def releaseIfDrained(st: JS): JS =
    if (st.j.closeCalled and st.j.release == NotReleased and drained(st.j))
      toSession({ ...st, j: { ...st.j, release: Releasing } }, SStop)
    else st

  // ---------------------------------------------------------------------
  // Messages

  /**
   * `#lease`: its host started, it is asked for at once; once the job
   * stopped, its VM is created all the same, and disposed of.
   */
  pure def jLease(st: JS, id: int): JS = {
    val st1 = toSession(
      updLease({ ...st, j: { ...st.j, nextLease: id + 1 } }, id, _ => { ...noLease, requested: true }),
      SLease(id),
    )
    if (st1.j.stopped) giveUp(st1, id) else st1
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
  })
}
