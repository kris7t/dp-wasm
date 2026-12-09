/**
 * The properties of `leases`: safety against any host, correctness with an
 * honest host, and witnesses that the checks must reach.
 */
module leases_props {
  import vm.* from "./vm"
  import coordinator.* from "./coordinator"
  import host.* from "./host"
  import leases.* from "./leases"
  export leases.*

  // ---------------------------------------------------------------------
  // Safety against any host

  /** Every macrotask ran its microtasks to the end (checks `settle`'s unrolling). */
  val settled: bool = c.peer.rejected == Set() and (stopsJob(c) implies c.scopeClosed)

  /** A VM whose lease didn't hand it out is being disposed of, or has ended: none belongs to no one. */
  val notHandedOutIsDisposed: bool = IDS.forall(id => {
    val l = leaseOf(c, id)
    (l.started and l.outcome != Pending and l.outcome != HandedOut) implies (l.disposing or isExited(l))
  })

  /** Once the scope closed, every VM is being disposed of, or has ended. */
  val closedScopeDisposesAll: bool =
    c.scopeClosed implies IDS.forall(id => {
      val l = leaseOf(c, id)
      l.started implies (l.disposing or isExited(l))
    })

  /** A message that breaks the protocol makes the host lost. */
  val breachMakesLost: bool = ghost.breach implies (c.ending == Lost and c.peer.chanClosed)

  /**
   * Every coordinator step kept what it must (`stepKeeps`): no VM handed out
   * once its lease was given up or the scope closed; the first recorded
   * ending stands; a VM's end and a lease's outcome are decided once.
   */
  val stepsKept: bool = not(ghost.brokeStep)

  /** Released only once drained: every lease settled, every VM ended. */
  val releasedWhenDrained: bool = c.release != NotReleased implies drained(c)

  /**
   * `Cleanup` is `clean` only if no VM ended `host_lost` or `unconfirmed`,
   * no lease failed with its host lost, and the release fulfilled.
   */
  val cleanIsClean: bool =
    c.cleanup == Clean implies all {
      c.release == Released,
      IDS.forall(id => {
        val l = leaseOf(c, id)
        l.exit != Ended(HostLost) and l.exit != Ended(Unconfirmed) and l.outcome != FailedLost
      }),
    }

  /**
   * A job is `clean` only if its host didn't go away (or wasn't killed) while
   * a VM was there: a VM's end that its host didn't report or confirm is
   * never taken for a clean one.
   */
  val cleanNeedsHost: bool = c.cleanup == Clean implies not(ghost.closedUnderVms)

  /** A VM that ended `unconfirmed` fails the job; one lost makes it at best `lost`. */
  val cleanupReflectsEnds: bool =
    c.cleanup != NoCleanup implies all {
      IDS.exists(id => leaseOf(c, id).exit == Ended(Unconfirmed)) implies c.cleanup == CleanupFailed,
      IDS.exists(id => leaseOf(c, id).exit == Ended(HostLost)) implies c.cleanup != Clean,
    }

  val safety: bool = and {
    settled,
    notHandedOutIsDisposed,
    closedScopeDisposesAll,
    breachMakesLost,
    stepsKept,
    releasedWhenDrained,
    cleanIsClean,
    cleanNeedsHost,
    cleanupReflectsEnds,
  }

  /**
   * Not a property of the implementation yet, so not checked: a breach of
   * the protocol, or a host lost, while the job has no VM there reaches
   * `RemoteVmProvider` but not `Leases`, whose `Cleanup` can then be `clean`.
   */
  val breachNotClean: bool = c.cleanup == Clean implies (not(ghost.breach) and c.ending != Lost)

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
      not(c.lost),
      c.unconfirmed == 0,
      c.ending != Lost,
      IDS.forall(id => leaseOf(c, id).outcome != FailedLost),
      c.cleanup == NoCleanup or c.cleanup == Clean or c.release == ReleaseFailed,
    }

  /**
   * A VM ends, as the coordinator records it, the way it ended in the host;
   * and an end other than `disposed` is one the host reported. Once the host
   * was stopped on purpose, VMs still there end `disposed`, whatever the
   * host made of them (see `RemoteVmProvider.closedExit`).
   */
  val honestFaithfulEnds: bool =
    honest implies IDS.forall(id => {
      val v = recOf(h, id).vm
      match leaseOf(c, id).exit {
        | Ended(r) =>
          (r == Disposed and c.ending == Stopped) or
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
      (isExited(leaseOf(c, id)) and not(c.peer.chanClosed)) implies not(vmLive(recOf(h, id).vm)))

  /** The host reports a VM's exit before it confirms disposing of it or failing its lease. */
  val honestReportsExitFirst: bool =
    honest implies IDS.forall(id => not(recOf(h, id).confirmedEarly))

  /**
   * Every request gets its reply: once the host has nothing left to do and
   * every message was read, no request waits, and every lease settled.
   */
  val honestAnswers: bool =
    (honest and idle(h) and c2h.length() == 0 and h2c.length() == 0 and not(c.peer.chanClosed)) implies all {
      c.peer.pending == Set(),
      IDS.forall(id => leaseOf(c, id).started implies leaseOf(c, id).outcome != Pending),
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

  val noCleanHonestJob: bool = not(honest and c.nextId == N and c.cleanup == Clean and
    IDS.exists(id => leaseOf(c, id).outcome == HandedOut))
  val noCrashReported: bool = not(honest and IDS.exists(id => leaseOf(c, id).exit == Ended(Crashed)))
  val noGiveUpWhileBooting: bool = not(honest and c.cleanup == Clean and
    IDS.exists(id => leaseOf(c, id).givenUp and recOf(h, id).vm == HEnded(Disposed)))
  val noLostJob: bool = c.cleanup != CleanupLost
  val noStoppedLease: bool = IDS.forall(id => leaseOf(c, id).outcome != FailedStopped)
  val noHostExitWithVms: bool = not(honest and h.exited and
    IDS.exists(id => recOf(h, id).vm == HEnded(Disposed) and not(recOf(h, id).sentExit)))
  val noFailedJob: bool = not(c.cleanup == CleanupFailed and c.release == Released)
}
