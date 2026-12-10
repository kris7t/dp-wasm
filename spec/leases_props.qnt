/**
 * The properties of `leases`: safety against any host, correctness with an
 * honest host, and witnesses that the checks must reach.
 */
module leases_props {
  import vm.* from "./vm"
  import job_vms.* from "./job_vms"
  import host_session.* from "./host_session"
  import host.* from "./host"
  import leases.* from "./leases"
  export leases.*

  /** Whether the lease `id` has asked for its VM, and so has one. */
  def started(id: int): bool = id < job.nextLease and leaseOf(job, id).requested

  /** Whether the VM of lease `id` is being disposed of, or has ended. */
  def disposingOrEnded(id: int): bool =
    vmOfLease(session, id).disposing or leaseOf(job, id).exit != NoExit

  /** The honest host's record of the VM of lease `id`, if it asked for one. */
  def hostRec(id: int): HRec = if (started(id)) recOf(h, vmIdOf(session, id)) else noRec

  // ---------------------------------------------------------------------
  // Safety against any host

  /**
   * Every outside event was processed with all it caused, as the mailbox
   * does: nothing is left in it, no failed request waits for its handler,
   * and a job with reason to stop has stopped.
   */
  val settled: bool = and {
    not(ghost.overflowed),
    session.rejected == List(),
    (job.lost or job.unconfirmed > 0) implies job.stopped,
  }

  /** The job and the session agree on how each VM ended: the session tells the job at once. */
  val sameEnds: bool =
    IDS.forall(id => started(id) implies leaseOf(job, id).exit == vmOfLease(session, id).exit)

  /** A VM whose lease didn't hand it out is being disposed of, or has ended: none belongs to no one. */
  val notHandedOutIsDisposed: bool = IDS.forall(id => {
    val o = leaseOf(job, id).outcome
    val settledOtherwise = started(id) and o != Pending and o != HandedOut
    settledOtherwise implies disposingOrEnded(id)
  })

  /** Once the job stopped, every VM is being disposed of, or has ended. */
  val stoppedDisposesAll: bool =
    job.stopped implies IDS.forall(id => started(id) implies disposingOrEnded(id))

  /** A message that breaks the protocol makes the host lost. */
  val breachMakesLost: bool = ghost.breach implies (session.ending == Lost and chanClosed)

  /**
   * Every coordinator step kept what it must (`stepKeeps`): no VM handed out
   * once its lease was given up or the job stopped; no host started, and no
   * lease asked of one, once the job stopped; the first recorded ending
   * stands; a VM's end and a lease's outcome are decided once.
   */
  val stepsKept: bool = not(ghost.brokeStep)

  /** Released only once drained: every lease settled, and every VM ended. */
  val releasedWhenDrained: bool =
    job.release != NotReleased implies IDS.forall(id =>
      id < job.nextLease implies leaseOf(job, id).outcome != Pending and
        (started(id) implies leaseOf(job, id).exit != NoExit))

  /**
   * `Cleanup` is `clean` only if no VM ended `host_lost` or `unconfirmed`,
   * no lease failed with its host lost, and the release fulfilled.
   */
  val cleanIsClean: bool =
    job.cleanup == Clean implies all {
      job.release == Released,
      IDS.forall(id => {
        val l = leaseOf(job, id)
        l.exit != Ended(HostLost) and l.exit != Ended(Unconfirmed) and l.outcome != FailedLost
      }),
    }

  /**
   * A job is `clean` only if its host didn't go away (or wasn't killed) while
   * a VM was there: a VM's end that its host didn't report or confirm is
   * never taken for a clean one.
   */
  val cleanNeedsHost: bool = job.cleanup == Clean implies not(ghost.closedUnderVms)

  /** A VM that ended `unconfirmed` fails the job; one lost makes it at best `lost`. */
  val cleanupReflectsEnds: bool =
    job.cleanup != NoCleanup implies all {
      IDS.exists(id => leaseOf(job, id).exit == Ended(Unconfirmed)) implies job.cleanup == CleanupFailed,
      IDS.exists(id => leaseOf(job, id).exit == Ended(HostLost)) implies job.cleanup != Clean,
    }

  /**
   * A job is `clean` only if its host was neither in breach of the protocol
   * nor lost, whether or not a VM of it was there.
   */
  val breachNotClean: bool = job.cleanup == Clean implies (not(ghost.breach) and session.ending != Lost)

  /** A lease that never asked for a VM was never handed one. */
  val unstartedNotHandedOut: bool =
    IDS.forall(id => (id < job.nextLease and not(started(id))) implies leaseOf(job, id).outcome != HandedOut)

  /**
   * Leases wait for the host only while it is to start: none once it
   * started, didn't, or the job stopped.
   */
  val waitsOnlyForStart: bool =
    job.waiting != List() implies (not(job.stopped) and (job.host == HostQueued or job.host == HostStarting))

  /** A host that starts after the job was released is stopped at once. */
  val noHostAfterRelease: bool =
    (job.release != NotReleased and job.host == HostStarted) implies session.ending != NoEnding

  val safety: bool = and {
    settled,
    sameEnds,
    notHandedOutIsDisposed,
    stoppedDisposesAll,
    breachMakesLost,
    stepsKept,
    releasedWhenDrained,
    cleanIsClean,
    cleanNeedsHost,
    cleanupReflectsEnds,
    breachNotClean,
    unstartedNotHandedOut,
    waitsOnlyForStart,
    noHostAfterRelease,
  }

  // ---------------------------------------------------------------------
  // Correctness with an honest host

  /**
   * Never taken for lost or in breach of the protocol: no `host_lost` or
   * `unconfirmed` end, no lease failed with its host lost, nothing reported
   * of an unknown VM; so the job's `Cleanup` is `clean` unless its release
   * fails.
   */
  val honestNotLost: bool =
    honest implies all {
      not(ghost.breach),
      not(job.lost),
      job.unconfirmed == 0,
      session.ending != Lost,
      IDS.forall(id => leaseOf(job, id).outcome != FailedLost),
      job.cleanup == NoCleanup or job.cleanup == Clean or job.release == ReleaseFailed,
    }

  /**
   * A VM ends, as the coordinator records it, the way it ended in the host;
   * and an end other than `disposed` is one the host reported. Once the host
   * was stopped on purpose, VMs still there end `disposed`, whatever the
   * host made of them (see `HostSession.closedExit`).
   */
  val honestFaithfulEnds: bool =
    honest implies IDS.forall(id => {
      val v = hostRec(id).vm
      match leaseOf(job, id).exit {
        | Ended(r) =>
          (r == Disposed and session.ending == Stopped) or
            ((vmEnded(v) implies v == HEnded(r)) and (r != Disposed implies v == HEnded(r)))
        | NoExit => true
      }
    })

  /**
   * The coordinator takes a VM for ended only once the host is done with it
   * (or never had it), unless the channel closed: then whoever tears the
   * host down confirms it.
   */
  val honestEndsAreReal: bool =
    honest implies IDS.forall(id =>
      (leaseOf(job, id).exit != NoExit and not(chanClosed)) implies not(vmLive(hostRec(id).vm)))

  /** The host reports a VM's exit before it confirms disposing of it or failing its lease. */
  val honestReportsExitFirst: bool =
    honest implies IDS.forall(id => not(recOf(h, id).confirmedEarly))

  /**
   * Every request gets its reply: once the host has nothing left to do and
   * every message was read, no request waits, and every lease settled.
   */
  val honestAnswers: bool =
    (honest and idle(h) and c2h.length() == 0 and h2c.length() == 0 and not(chanClosed)) implies all {
      session.pending == List(),
      IDS.forall(id => started(id) implies leaseOf(job, id).outcome != Pending),
    }

  /** When the channel closes, the host disposes of every VM and exits. */
  val honestHostCleansUp: bool =
    (honest and h.exited) implies IDS.forall(id => not(vmLive(recOf(h, id).vm)))

  val correctness: bool = and {
    honestNotLost,
    honestFaithfulEnds,
    honestEndsAreReal,
    honestReportsExitFirst,
    honestAnswers,
    honestHostCleansUp,
  }

  val allInvariants: bool = safety and correctness

  // ---------------------------------------------------------------------
  // Witnesses: each must be violated, showing that the checks reach it.

  val noCleanHonestJob: bool = not(honest and job.cleanup == Clean and
    IDS.exists(id => leaseOf(job, id).outcome == HandedOut))
  val noCrashReported: bool = not(honest and IDS.exists(id => leaseOf(job, id).exit == Ended(Crashed)))
  val noGiveUpWhileBooting: bool = not(honest and job.cleanup == Clean and
    IDS.exists(id => ghost.givenUp.contains(id) and hostRec(id).vm == HEnded(Disposed)))
  val noLostJob: bool = job.cleanup != CleanupLost
  val noStoppedLease: bool = IDS.forall(id => leaseOf(job, id).outcome != FailedStopped)
  val noHostExitWithVms: bool = not(honest and h.exited and
    IDS.exists(id => recOf(h, id).vm == HEnded(Disposed) and not(recOf(h, id).sentExit)))
  val noFailedJob: bool = not(job.cleanup == CleanupFailed and job.release == Released)
  val noHostFailedUnderLease: bool = not(job.host == HostFailed and
    IDS.exists(id => leaseOf(job, id).outcome == FailedError and not(started(id))))
  val noLeaseAfterTurnFailed: bool = not(job.turn == TNone and job.nextLease > 0 and
    IDS.exists(id => leaseOf(job, id).outcome == FailedError and not(started(id))))
  val noHostStoppedAsItStarts: bool = not(job.release != NotReleased and job.host == HostStarted and
    IDS.forall(id => not(started(id))) and job.nextLease > 0)
}
