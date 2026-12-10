/**
 * The local properties of `HostServer`'s model (`host`), and witnesses of
 * its obligations (see spec/system.json).
 */
module host_props {
  import vm.* from "./vm"
  import host.* from "./host"
  import honest_host.* from "./honest_host"

  /** It reports a VM's exit before it confirms disposing of it or failing its lease. */
  pure def reportsExitFirst(h: Host): bool = h.recs.keys().forall(id => not(recOf(h, id).confirmedEarly))

  /** Once the channel closed, it disposed of every VM and exited. */
  pure def cleansUp(h: Host): bool = h.exited implies h.recs.keys().forall(id => not(vmLive(recOf(h, id).vm)))

  // Witnesses: each must be violated.

  pure def noLeaseGranted(a: HonestHost): bool = a.vms.keys().forall(id => viewOf(a, id).lease != LGranted)
  pure def noDisposalConfirmed(a: HonestHost): bool = a.vms.keys().forall(id => viewOf(a, id).disposal != DConfirmed)
  pure def noRefusalWithoutVm(a: HonestHost): bool =
    a.vms.keys().forall(id => not(viewOf(a, id).lease == LRefused and not(viewOf(a, id).exitReported)))
  pure def noCrashReported(h: Host): bool =
    h.recs.keys().forall(id => recOf(h, id).vm != HEnded(Crashed) or not(recOf(h, id).sentExit))
  pure def noExitWithVms(h: Host): bool =
    not(h.exited and h.recs.keys().exists(id => recOf(h, id).vm == HEnded(Disposed) and not(recOf(h, id).sentExit)))
}
