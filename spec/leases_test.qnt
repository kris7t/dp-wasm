/**
 * Scenarios of `leases`, run by `quint test`: each a run of the state
 * machine, with the invariants checked at every step.
 */
module leases_test {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import job_vms.* from "./job_vms"
  import host_session.* from "./host_session"
  import host.* from "./host"
  import leases_props(N = 2, MAX_FORGED = 2, HOSTS = Set(true, false)).* from "./leases_props"

  /** An honest host leases a VM, which crashes; the job is clean. */
  run honestCrashIsCleanTest =
    initWith(true)
      .then(cLease)
      .then(hReceive)
      .then(hCreateOf(0))
      .then(hBootOkOf(0))
      .then(cReceive)
      .expect(leaseOf(job, 0).outcome == HandedOut and allInvariants)
      .then(hVmEndsOf(0, Crashed))
      .then(cReceive)
      .expect(leaseOf(job, 0).exit == Ended(Crashed) and allInvariants)
      .then(cClose)
      .then(hEof)
      .then(cEnd)
      .then(cReleasedOf(true))
      .expect(job.cleanup == Clean and allInvariants)

  /**
   * A lease given up while its VM boots: the host reports the VM's exit
   * before it confirms the disposal and the lease's failure.
   */
  run giveUpWhileBootingTest =
    initWith(true)
      .then(cLease)
      .then(hReceive)
      .then(hCreateOf(0))
      .then(cGiveUpOf(0))
      .expect(leaseOf(job, 0).outcome == GivenUp and c2h == [Dispose(0)])
      .then(hReceive)
      .then(hVmStoppedOf(0))
      .then(hBootRejectOf(0))
      .expect(h2c == [Exited({ id: 0, reason: Disposed }), DisposeOk(0), LeaseErr(0)] and allInvariants)
      .then(cReceive)
      .then(cReceive)
      .then(cReceive)
      .expect(leaseOf(job, 0).exit == Ended(Disposed) and session.pending == List() and allInvariants)

  /** The pool closes while a VM runs: the VM ends `disposed`, and the host disposes of it and exits. */
  run stoppedWhileRunningTest =
    initWith(true)
      .then(cLease)
      .then(hReceive)
      .then(hCreateOf(0))
      .then(hBootOkOf(0))
      .then(cReceive)
      .then(cStop)
      .then(cEnd)
      .expect(leaseOf(job, 0).exit == Ended(Disposed) and allInvariants)
      .then(hEof)
      .expect(h.exited and recOf(h, 0).vm == HEnded(Disposed) and allInvariants)

  /** A compromised host reports a VM it wasn't asked for: lost, and its VMs with it. */
  run unknownVmMakesLostTest =
    initWith(false)
      .then(cLease)
      .then(xSendOf(Exited({ id: 1, reason: Crashed })))
      .then(cReceive)
      // The job stops at once: the pending lease is given up.
      .expect(session.ending == Lost and leaseOf(job, 0).outcome == GivenUp and allInvariants)
      .then(cEnd)
      .expect(leaseOf(job, 0).exit == Ended(HostLost) and allInvariants)
      .then(cClose)
      .then(cReleasedOf(true))
      .expect(job.cleanup == CleanupLost and allInvariants)

  /** The same report while the job has no VM there: lost all the same. */
  run breachWithoutVmsIsLostTest =
    initWith(false)
      .then(xSendOf(Exited({ id: 1, reason: Crashed })))
      .then(cReceive)
      .expect(session.ending == Lost and ghost.breach and job.stopped)
      .then(cClose)
      .then(cReleasedOf(true))
      .expect(job.cleanup == CleanupLost and allInvariants)

  /**
   * A bound runs out while the job has no VM, and the job is released
   * before the channel's close handlers run: lost all the same.
   */
  run killedWithoutVmsIsLostTest =
    initWith(false)
      .then(cKill)
      .then(cClose)
      .then(cReleasedOf(true))
      .expect(not(session.ended) and job.cleanup == CleanupLost and allInvariants)

  /**
   * A host closes its channel while the job has no VM, its process not known
   * to have exited: lost all the same, once the channel's close handlers run.
   */
  run closedWithoutVmsIsLostTest =
    initWith(false)
      .then(xClose)
      .then(cEofOf(false))
      .then(cEnd)
      .expect(session.ending == Lost and job.stopped and allInvariants)
      .then(cClose)
      .then(cReleasedOf(true))
      .expect(job.cleanup == CleanupLost and allInvariants)
}
