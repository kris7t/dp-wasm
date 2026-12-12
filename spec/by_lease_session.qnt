/**
 * The contract of `HostSession` toward the job, in the `by_lease`
 * abstraction (see "Concrete and abstract" in docs/formal-verification.md):
 * what the job may rely on about one of its leases, against any host.
 *
 * Safety: it answers a lease once, and only one asked; one given up only as
 * given up; it hands one out, or tells it was refused, only while the
 * channel is open. It reports the lease's VM's end once, only of a lease
 * asked. The requests that failed as the channel closed it tells in one
 * message, only once it closed: the lease failed, and its VM ended, as the
 * host was stopped, or else lost. It tells the host lost once, only once
 * the channel closed, and never once stopped. It sends the host nothing
 * once the channel closed, the end of its stream included.
 *
 * Progress (its fair label): a lease given up, and once the channel closed
 * a lease asked, is answered, and its VM's end reported.
 */
module by_lease_session {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import by_lease_messages.* from "./by_lease_messages"

  type ByLeaseSessionState = {
    asked: bool,
    givenUp: bool,
    answered: bool,
    exitReported: bool,
    /** The channel closed: either end ended its stream. */
    closed: bool,
    /** The host is stopped, as the first reason it ends. */
    stopped: bool,
    lostReported: bool,
  }

  /** What it does on its own (`Settling`), or relays from the host. */
  type ByLeaseSessionLabel = Settling | Relaying

  pure val FAIR: Set[ByLeaseSessionLabel] = Set(Settling)

  pure val init: ByLeaseSessionState = {
    asked: false,
    givenUp: false,
    answered: false,
    exitReported: false,
    closed: false,
    stopped: false,
    lostReported: false,
  }

  type ByLeaseSessionOut = { toHost: List[HostAsked], toJob: List[JobTold] }

  type ByLeaseSessionResult = { s: ByLeaseSessionState, out: ByLeaseSessionOut }

  pure def unchanged(k: ByLeaseSessionState): ByLeaseSessionResult = { s: k, out: { toHost: List(), toJob: List() } }

  /** Stopped, unless lost first. */
  pure def stop(k: ByLeaseSessionState): ByLeaseSessionResult = unchanged({ ...k, stopped: k.stopped or not(k.lostReported) })

  pure def receive_jobIn(k: ByLeaseSessionState, m: JobAsk): ByLeaseSessionResult = match m {
    | AskLease => unchanged({ ...k, asked: true })
    | AskGiveUp => unchanged({ ...k, givenUp: true })
    | AskDispose => unchanged(k)
    | AskStop => stop(k)
    | AskInvalid => unchanged(k)
  }

  pure def receive_pool(k: ByLeaseSessionState, m: ProcessEvent): ByLeaseSessionResult = stop(k)

  pure def receive_process(k: ByLeaseSessionState, m: ProcessEvent): ByLeaseSessionResult =
    if (m == PStop) stop(k) else unchanged(k)

  pure def receive_wire(k: ByLeaseSessionState, m: HostTold): ByLeaseSessionResult =
    if (m == HeardEnd) unchanged({ ...k, closed: true }) else unchanged(k)

  // ---------------------------------------------------------------------
  // To the host

  pure def may_toHost(k: ByLeaseSessionState, m: HostAsked): bool = not(k.closed)

  pure def send_toHost(k: ByLeaseSessionState, m: HostAsked): ByLeaseSessionState =
    if (m == AskedEnd) { ...k, closed: true } else k

  pure def label_toHost(k: ByLeaseSessionState, m: HostAsked): ByLeaseSessionLabel = Relaying

  // ---------------------------------------------------------------------
  // To the job

  /** How a request failed as the channel closed. */
  pure def closedFailure(k: ByLeaseSessionState): Failure = if (k.stopped) FStopped else FLost

  pure def closedReason(k: ByLeaseSessionState): Reason = if (k.stopped) Disposed else HostLost

  /** Its lease may be answered, other than as given up. */
  pure def answerable(k: ByLeaseSessionState): bool = k.asked and not(k.answered) and not(k.givenUp)

  pure def may_toJob(k: ByLeaseSessionState, m: JobTold): bool = match m {
    | ToldLeased => answerable(k) and not(k.closed)
    | ToldFailed(f) =>
      if (f == FGivenUp) k.asked and not(k.answered) and k.givenUp
      else f == FRefused and answerable(k) and not(k.closed)
    | ToldExited(_) => k.asked and not(k.exitReported)
    | ToldRejected(x) => and {
      k.closed,
      x.leases.length() + x.exits.length() > 0,
      x.leases.length() <= 1,
      x.exits.length() <= 1,
      // (`if`, not `or`: TLC evaluates both sides of a disjunction in an action.)
      if (x.leases.length() == 0) true else answerable(k) and x.leases[0] == closedFailure(k),
      if (x.exits.length() == 0) true else k.asked and not(k.exitReported) and x.exits[0] == closedReason(k),
    }
    | ToldLost => k.closed and not(k.lostReported) and not(k.stopped)
    | ToldOther => false
  }

  pure def send_toJob(k: ByLeaseSessionState, m: JobTold): ByLeaseSessionState = match m {
    | ToldLeased => { ...k, answered: true }
    | ToldFailed(_) => { ...k, answered: true }
    | ToldExited(_) => { ...k, exitReported: true }
    | ToldRejected(x) => { ...k, answered: k.answered or x.leases.length() > 0, exitReported: k.exitReported or x.exits.length() > 0 }
    | ToldLost => { ...k, lostReported: true }
    | ToldOther => k
  }

  pure def label_toJob(k: ByLeaseSessionState, m: JobTold): ByLeaseSessionLabel =
    if (k.closed or m == ToldFailed(FGivenUp)) Settling else Relaying

  pure def final(k: ByLeaseSessionState): bool = true
}
