/**
 * The local properties of `HostServer`'s model (`host`), and witnesses of
 * its obligations (see spec/system.json), of a VM and the shared state.
 */
module host_props {
  import vm.* from "./vm"
  import host.* from "./host"
  import honest_host.* from "./honest_host"

  /** It reports a VM's exit before it confirms disposing of it or failing its lease. */
  pure def reportsExitFirst(g: HostShared, r: HRec): bool = not(r.confirmedEarly)

  /** Once the channel closed, it disposed of every VM and exited. */
  pure def cleansUp(g: HostShared, r: HRec): bool = g.exited implies not(vmLive(r.vm))

  // Witnesses: each must be violated.

  pure def noLeaseGranted(c: HonestShared, v: HView): bool = v.lease != LGranted
  pure def noDisposalConfirmed(c: HonestShared, v: HView): bool = v.disposal != DConfirmed
  pure def noRefusalWithoutVm(c: HonestShared, v: HView): bool = not(v.lease == LRefused and not(v.exitReported))
  pure def noCrashReported(g: HostShared, r: HRec): bool = r.vm != HEnded(Crashed) or not(r.sentExit)
  pure def noExitWithVms(g: HostShared, r: HRec): bool = not(g.exited and r.vm == HEnded(Disposed) and not(r.sentExit))
}
