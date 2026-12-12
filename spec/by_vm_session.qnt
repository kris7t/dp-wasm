/**
 * The contract of `HostSession` toward its host, in the `by_vm`
 * abstraction: of one VM, it asks the host to lease it once, and not once
 * it asked for a VM numbered above it; to dispose of it only once leased,
 * once; it ends its stream once, and sends nothing after. What the job
 * asks, and what it tells the job, are of leases, not VMs: nothing to a
 * VM's view.
 */
module by_vm_session {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import by_vm_messages.* from "./by_vm_messages"

  type ByVmSessionState = { leased: bool, passed: bool, disposed: bool, closed: bool }

  type ByVmSessionLabel = Requesting | Idle

  pure val FAIR: Set[ByVmSessionLabel] = Set()

  pure val init: ByVmSessionState = { leased: false, passed: false, disposed: false, closed: false }

  type ByVmSessionOut = { toHost: List[LeaseRequest], toJob: List[JMsg] }

  pure def unchanged(k: ByVmSessionState): { s: ByVmSessionState, out: ByVmSessionOut } = { s: k, out: { toHost: List(), toJob: List() } }

  pure def receive_jobIn(k: ByVmSessionState, m: SMsg): { s: ByVmSessionState, out: ByVmSessionOut } = unchanged(k)

  pure def receive_pool(k: ByVmSessionState, m: ProcessEvent): { s: ByVmSessionState, out: ByVmSessionOut } = unchanged(k)

  pure def receive_process(k: ByVmSessionState, m: ProcessEvent): { s: ByVmSessionState, out: ByVmSessionOut } = unchanged(k)

  pure def receive_wire(k: ByVmSessionState, m: FromHostP): { s: ByVmSessionState, out: ByVmSessionOut } = unchanged(k)

  pure def may_toHost(k: ByVmSessionState, m: LeaseRequest): bool =
    not(k.closed) and match m {
      | ALease => not(k.leased) and not(k.passed)
      | ADispose => k.leased and not(k.disposed)
      | AEnd => true
      | ALeaseAbove => true
      | AInvalid => false
    }

  pure def send_toHost(k: ByVmSessionState, m: LeaseRequest): ByVmSessionState = match m {
    | ALease => { ...k, leased: true }
    | ADispose => { ...k, disposed: true }
    | AEnd => { ...k, closed: true }
    | ALeaseAbove => { ...k, passed: true }
    | AInvalid => k
  }

  pure def label_toHost(k: ByVmSessionState, m: LeaseRequest): ByVmSessionLabel = Requesting

  pure def may_toJob(k: ByVmSessionState, m: JMsg): bool = false

  pure def send_toJob(k: ByVmSessionState, m: JMsg): ByVmSessionState = k

  pure def label_toJob(k: ByVmSessionState, m: JMsg): ByVmSessionLabel = Requesting

  pure def final(k: ByVmSessionState): bool = true
}
