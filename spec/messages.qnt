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

  /** The lease a rejection is about, by its number. */
  pure def rejectionRef(x: Rejection): int = match x { | RFailed(f) => f.id | RExited(e) => e.id }

  /** Whether a batch of rejections tells of a lease there could be none of (a negative number). */
  pure def anyNegative(l: List[Rejection]): bool = l.foldl(false, (b, x) => b or rejectionRef(x) < 0)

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

  /**
   * What the job tells a session, for parts indexed by lease (see "Reducing
   * over leases" in docs/formal-verification.md): about a lease, to ask for
   * its VM, give it up, or dispose of it; globally, to stop the host.
   */
  type JobToSession = JsLease | JsGiveUp | JsDispose | JsStop

  pure val JOB_TO_SESSION_ABOUT: Set[JobToSession] = Set(JsLease, JsGiveUp, JsDispose)
  pure val JOB_TO_SESSION_GLOBAL: Set[JobToSession] = Set(JsStop)

  /**
   * What a session tells the job. About a lease: its VM handed out, its
   * lease failed, its VM ended, or, among the requests that failed as the
   * channel closed, its lease or its VM's disposal. Globally: the host lost.
   */
  type SessionToJob =
    | SjLeased
    | SjLeaseFailed(Failure)
    | SjExited(Reason)
    | SjRejectedLease(Failure)
    | SjRejectedExit(Reason)
    | SjHostLost

  pure val SESSION_TO_JOB_ABOUT: Set[SessionToJob] =
    Set(SjLeased)
      .union(Set(FGivenUp, FLost, FStopped, FRefused).map(f => SjLeaseFailed(f)))
      .union(REASONS.map(r => SjExited(r)))
      .union(Set(FLost, FStopped).map(f => SjRejectedLease(f)))
      .union(Set(HostLost, Disposed).map(r => SjRejectedExit(r)))
  pure val SESSION_TO_JOB_GLOBAL: Set[SessionToJob] = Set(SjHostLost)

  /** A message in the mailbox, for its core. */
  type Msg = ToJob(JMsg) | ToSession(SMsg)
}
