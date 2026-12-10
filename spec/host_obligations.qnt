/**
 * The obligations of the honest host's `HostServer` (see "Verifying the
 * system by parts" in docs/formal-verification.md): its model (`host`),
 * driven by an environment that sends whatever the coordinator may send
 * (`to_host`), refines the honest host's contract (`honest_host`).
 *
 * - R: no step of the host sends what the contract doesn't allow
 *   (`refines`), and the host reads every request (`accepts`).
 * - P: under the host's own fairness only, each request is answered
 *   (`answers`).
 * - L: the host's own properties (`reportsExitFirst`, `cleansUp`).
 * - V: the witnesses below must each be violated.
 *
 * One step is one component's: the environment's steps change its monitor
 * and append to `c2h`, the host's change the host, pop `c2h`, and advance
 * the contract's monitor. So the step that first breaks the assumption
 * changes nothing the contract reads, and it holds a step longer
 * (hypothesis 2(a)).
 */
module host_obligations {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import host.* from "./host"
  import to_host.* from "./to_host"
  import honest_host.* from "./honest_host"

  /** VMs the coordinator may lease: ids 0 .. N-1. */
  const N: int

  pure val IDS = 0.to(N - 1)

  var h: Host
  /** The channel to the host: the coordinator appends, the host reads. */
  var c2h: List[C2H]
  /** The environment: what the coordinator sent (the assumption's monitor). */
  var env: ToHost
  /** The contract's monitor, advanced by the host's steps. */
  var contract: HonestHost
  /** A host step sent what the contract doesn't allow. */
  var broke: bool

  val vars = (h, c2h, env, contract, broke)

  action init = all {
    h' = newHost(N),
    c2h' = List(),
    env' = toHostInit,
    contract' = honestHostInit(N),
    broke' = false,
  }

  // ---------------------------------------------------------------------
  // The environment: any request the assumption allows, at any step

  action eRequest = all {
    nondet m = requests(env, N).oneOf()
    all {
      c2h' = c2h.append(m),
      env' = requested(env, m),
      h' = h,
      contract' = contract,
      broke' = broke,
    },
  }

  action eClose = all {
    not(env.closed),
    env' = { ...env, closed: true },
    h' = h,
    c2h' = c2h,
    contract' = contract,
    broke' = broke,
  }

  // ---------------------------------------------------------------------
  // The host

  /** A host step: from `seen` (the contract after the input read, if any), it sends `hs.out`. */
  action hostStep(hs: HS, seen: HonestHost, read: bool): bool = all {
    h' = hs.h,
    c2h' = if (read) c2h.tail() else c2h,
    contract' = sentAll(seen, hs.out),
    broke' = (broke or not(maySendAll(seen, hs.out))),
    env' = env,
  }

  action hReceive = all {
    not(h.exited),
    c2h.length() > 0,
    hostStep(serve(h, c2h.head()), hhReceived(contract, c2h.head()), true),
  }

  action hCreateOf(id: int): bool = all {
    not(h.exited),
    recOf(h, id).phase == HPending,
    recOf(h, id).vm == HNoVm,
    hostStep(createVm(h, id), contract, false),
  }

  /** The lease settles: its VM booted, or it rejects. */
  action hBootOf(id: int): bool = all {
    not(h.exited),
    recOf(h, id).phase == HPending,
    any {
      all { recOf(h, id).vm == HBooting or recOf(h, id).vm == HStopping, hostStep(bootOk(h, id), contract, false) },
      hostStep(bootReject(h, id), contract, false),
    },
  }

  /** A VM ends by itself. */
  action hVmEndsOf(id: int, reason: Reason): bool = all {
    not(h.exited),
    OWN_ENDS.contains(reason),
    vmLive(recOf(h, id).vm),
    hostStep(vmExit(h, id, reason), contract, false),
  }

  /** A disposed VM's threads stopped. */
  action hVmStoppedOf(id: int): bool = all {
    not(h.exited),
    recOf(h, id).vm == HStopping,
    hostStep(vmExit(h, id, Disposed), contract, false),
  }

  /** The coordinator's end closed, and all it sent was read. */
  action hEof = all {
    not(h.exited),
    env.closed,
    c2h.length() == 0,
    hostStep(hostEof(h), hhClosed(contract), false),
  }

  /** Both ends closed and the host exited: nothing more happens. */
  action finished = all {
    env.closed,
    h.exited,
    h' = h,
    c2h' = c2h,
    env' = env,
    contract' = contract,
    broke' = broke,
  }

  action hCreate = { nondet id = IDS.oneOf() hCreateOf(id) }
  action hBoot = { nondet id = IDS.oneOf() hBootOf(id) }
  action hVmEnds = { nondet id = IDS.oneOf() nondet reason = OWN_ENDS.oneOf() hVmEndsOf(id, reason) }
  action hVmStopped = { nondet id = IDS.oneOf() hVmStoppedOf(id) }

  action step = any {
    eRequest,
    eClose,
    hReceive,
    hCreate,
    hBoot,
    hVmEnds,
    hVmStopped,
    hEof,
    finished,
  }

  // ---------------------------------------------------------------------
  // R: refinement

  /** Every host step sent only what the contract allows. */
  val refines: bool = not(broke)

  /** The host reads every request the coordinator may send: it is there to read it. */
  val accepts: bool = c2h.length() > 0 implies not(h.exited)

  // ---------------------------------------------------------------------
  // L: the host's own properties

  /** It reports a VM's exit before it confirms disposing of it or failing its lease. */
  val reportsExitFirst: bool = IDS.forall(id => not(recOf(h, id).confirmedEarly))

  /** Once the channel closed, it disposed of every VM and exited. */
  val cleansUp: bool = h.exited implies IDS.forall(id => not(vmLive(recOf(h, id).vm)))

  val obligations: bool = refines and accepts and reportsExitFirst and cleansUp

  // ---------------------------------------------------------------------
  // P: progress, under the host's own fairness: it reads, boots, stops what
  // it disposes of, and exits once closed. Not its VMs' own ends, nor
  // anything of the environment.

  temporal hostFair = and {
    weakFair(hReceive, vars),
    weakFair(hEof, vars),
    IDS.forall(id => weakFair(hCreateOf(id), vars)),
    IDS.forall(id => weakFair(hBootOf(id), vars)),
    IDS.forall(id => weakFair(hVmStoppedOf(id), vars)),
  }

  temporal answers = hostFair implies IDS.forall(id => and {
    leasePending(contract, id).leadsTo(not(leasePending(contract, id))),
    disposalPending(contract, id).leadsTo(not(disposalPending(contract, id))),
  })

  // ---------------------------------------------------------------------
  // V: no dead ends (TLC's own deadlock check is off under `quint verify`),
  // and witnesses, each to be violated

  temporal noDeadEnd = always(enabled(step))

  val noLeaseGranted: bool = IDS.forall(id => viewOf(contract, id).lease != LGranted)
  val noDisposalConfirmed: bool = IDS.forall(id => viewOf(contract, id).disposal != DConfirmed)
  val noRefusalWithoutVm: bool = IDS.forall(id => not(viewOf(contract, id).lease == LRefused and not(viewOf(contract, id).exitReported)))
  val noCrashReported: bool = IDS.forall(id => recOf(h, id).vm != HEnded(Crashed) or not(recOf(h, id).sentExit))
  val noExitWithVms: bool = not(h.exited and IDS.exists(id => recOf(h, id).vm == HEnded(Disposed) and not(recOf(h, id).sentExit)))
}

/** The instance checked. */
module host_obligations_2 {
  import host_obligations(N = 2).* from "./host_obligations"
}
