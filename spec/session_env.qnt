/**
 * What `HostSession` assumes of its environment, and stand-ins for the
 * parts around it that aren't components yet (see "Verifying the system by
 * parts" in docs/formal-verification.md), indexed by lease.
 *
 * Assumptions, each a safety monitor of one of its input ports:
 * - `FromJob`: the job asks for each lease once; it gives up only a lease
 *   asked, once; it disposes of a lease asked at most twice; it stops the
 *   host at most once.
 * - `WellFormedHost`, which also sees what the session sends the host: the
 *   host answers each lease asked of it at most once, reports the exit of a
 *   VM it was asked for at most once, confirms each disposal asked at most
 *   once, sends nothing else, and ends its stream once, last. This is what
 *   an honest host's contract implies, not what a compromised host does.
 * - `HonestProcess`, which also sees what the session sends the host: the
 *   host's process exits at most once, and only once the session ended its
 *   stream (an honest host exits only then).
 * - `HonestPool`: the pool stops the host at most once, at any time; no
 *   bound runs out (an honest host is timely).
 *
 * Stand-ins (outside contracts) for `JobVms` and the pool: they send what
 * the job and the pool may, and ignore what the session tells them.
 */
module session_env {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"

  // FromJob

  /** How many times it asked to dispose of the VM: twice at most. */
  type Disposals = NoDisposal | OneDisposal | TwoDisposals

  type JobAsks = { asked: bool, givenUp: bool, disposals: Disposals }

  pure val jobAsksInit: JobAsks = { asked: false, givenUp: false, disposals: NoDisposal }

  /** Representatives of the other leases' entries: one not asked for, one asked for. */
  pure val JOB_ASKS_REPS: Set[JobAsks] = Set(jobAsksInit, { ...jobAsksInit, asked: true })

  pure def mayPost(stopped: bool, j: JobAsks, m: JobToSession): bool = match m {
    | JsLease => not(j.asked)
    | JsGiveUp => j.asked and not(j.givenUp)
    | JsDispose => j.asked and j.disposals != TwoDisposals
    | JsStop => false
  }

  pure def posted(j: JobAsks, m: JobToSession): JobAsks = match m {
    | JsLease => { ...j, asked: true }
    | JsGiveUp => { ...j, givenUp: true }
    | JsDispose => { ...j, disposals: if (j.disposals == NoDisposal) OneDisposal else TwoDisposals }
    | JsStop => j
  }

  pure def mayStop(stopped: bool, m: JobToSession): bool = m == JsStop and not(stopped)

  // WellFormedHost

  type HostAnswers = { leased: bool, disposed: bool, answered: bool, exited: bool, confirmed: bool }

  pure val hostAnswersInit: HostAnswers = { leased: false, disposed: false, answered: false, exited: false, confirmed: false }

  /** A representative of the other leases' entries: one that may be sent anything about a lease. */
  pure val HOST_ANSWERS_REPS: Set[HostAnswers] = Set({ ...hostAnswersInit, leased: true, disposed: true })

  pure def wellFormed(ended: bool, h: HostAnswers, m: FromHostP): bool =
    not(ended) and match m {
      | VmLeaseOk => h.leased and not(h.answered)
      | VmLeaseErr => h.leased and not(h.answered)
      | VmExited(r) => h.leased and not(h.exited) and OWN_ENDS.union(Set(Disposed)).contains(r)
      | VmDisposeOk => h.disposed and not(h.confirmed)
      | _ => false
    }

  pure def hostAnswered(h: HostAnswers, m: FromHostP): HostAnswers = match m {
    | VmLeaseOk => { ...h, answered: true }
    | VmLeaseErr => { ...h, answered: true }
    | VmExited(_) => { ...h, exited: true }
    | VmDisposeOk => { ...h, confirmed: true }
    | _ => h
  }

  pure def mayHostEnd(ended: bool, m: FromHostP): bool = m == HostEnd and not(ended)

  pure def hostAsked(h: HostAnswers, m: ToHostP): HostAnswers = match m {
    | VmLease => { ...h, leased: true }
    | VmDispose => { ...h, disposed: true }
    | CoordinatorEnd => h
  }

  // HonestProcess

  type ProcessSeen = { exited: bool, sessionEnded: bool }

  pure val processSeenInit: ProcessSeen = { exited: false, sessionEnded: false }

  pure def honestMay(p: ProcessSeen, e: ProcessEvent): bool = e == PExited and not(p.exited) and p.sessionEnded

  pure def processExited(p: ProcessSeen, e: ProcessEvent): ProcessSeen = { ...p, exited: true }

  pure def processSawEnd(p: ProcessSeen, m: ToHostP): ProcessSeen =
    if (m == CoordinatorEnd) { ...p, sessionEnded: true } else p

  pure val PROCESS_EVENTS: Set[ProcessEvent] = Set(PExited, PKill, PStop)

  // HonestPool, and the pool's stand-in: it stops the host at most once.

  pure def poolMay(stopped: bool, e: ProcessEvent): bool = e == PStop and not(stopped)

  // The stand-in for `JobVms`: it asks for each lease once, gives it up and
  // disposes of it once each, and stops the host once.

  type JobStandIn = { asked: bool, gaveUp: bool, disposed: bool }

  pure val jobStandInInit: JobStandIn = { asked: false, gaveUp: false, disposed: false }


  pure def jobMay(stopped: bool, j: JobStandIn, m: JobToSession): bool = match m {
    | JsLease => not(j.asked)
    | JsGiveUp => j.asked and not(j.gaveUp)
    | JsDispose => j.asked and not(j.disposed)
    | JsStop => false
  }

  pure def jobSent(j: JobStandIn, m: JobToSession): JobStandIn = match m {
    | JsLease => { ...j, asked: true }
    | JsGiveUp => { ...j, gaveUp: true }
    | JsDispose => { ...j, disposed: true }
    | JsStop => j
  }

  pure def jobMayStop(stopped: bool, m: JobToSession): bool = m == JsStop and not(stopped)
}
