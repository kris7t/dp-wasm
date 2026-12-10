/**
 * The messages between the coordinator's cores (packages/core/src/mailbox.ts):
 * a job's `JobVms` (job_vms.qnt) and the `HostSession` of its host
 * (host_session.qnt), as far as the models tell them apart. One host, so no
 * host is named; a VM is named by its lease.
 */
module messages {
  import vm.* from "./vm"
  import wire.* from "./wire"

  /** `LeaseFailure`. */
  type Failure = FGivenUp | FLost | FStopped | FRefused

  /** `Rejection`: what a request that failed as the channel closed meant for its VM. */
  type Rejection = RFailed({ id: int, failure: Failure }) | RExited({ id: int, reason: Reason })

  /** `SessionMessage`. */
  type SMsg =
    | SLease(int)
    | SGiveUp(int)
    | SDispose(int)
    | SStop
    | SKill
    | SExited
    | SReceived(H2C)
    | SEnded
    | SSettle

  /** `JobVmsMessage`. */
  type JMsg =
    | JLease(int)
    | JGiveUp(int)
    | JDispose(int)
    | JClose
    | JLeased(int)
    | JLeaseFailed({ id: int, failure: Failure })
    | JExited({ id: int, reason: Reason })
    | JRejected(List[Rejection])
    | JHostLost
    | JReleased(bool)
    /** The job has its turn to have hosts, or can't have one. */
    | JTurn(bool)
    /** Its host started, or didn't. */
    | JHostStarted(bool)

  /** What a session hears of its host process and its pool: it exited, a bound ran out, or the pool stops it. */
  type ProcessEvent = PExited | PKill | PStop

  /** A message in the mailbox, for its core. */
  type Msg = ToJob(JMsg) | ToSession(SMsg)
}
