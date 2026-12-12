/**
 * What `HostSession` assumes of its environment, and stand-ins for the
 * parts around it that aren't components yet (see "Verifying the system by
 * parts" in docs/formal-verification.md), indexed by lease.
 *
 * Assumptions, each a safety monitor of one of its input ports:
 * - `FromJob`: the job asks for each lease once; it gives up only a lease
 *   asked, once; it disposes of a lease asked at most twice; it stops the
 *   host at most once.
 * - `AnyHost`: the host sends anything, about any lease or globally, until
 *   it ends its stream: it may be compromised. Only the channel's end is
 *   promised, by the channel.
 * - `AnyProcess`: the host's process exits once, at any time; it may be
 *   killed at any time.
 * - `PoolStops`: the pool stops the host at most once, at any time.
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

  // AnyHost: whatever a host sends, compromised or not, up to the end of
  // its stream, which the channel makes the last thing read (a close ends
  // it both ways).

  pure def anyHostMay(ended: bool, m: FromHostP): bool = not(ended)

  pure def anyHostSent(ended: bool, m: FromHostP): bool = ended or m == HostEnd

  // AnyProcess: the host's process exits once, at any time, and may be
  // killed at any time (by the watchdogs, which a host triggers at will by
  // not answering pings, or by not ending a VM disposed of).

  pure def anyProcessMay(exited: bool, e: ProcessEvent): bool =
    e == PKill or (e == PExited and not(exited))

  pure def anyProcessSent(exited: bool, e: ProcessEvent): bool = exited or e == PExited

  pure val PROCESS_EVENTS: Set[ProcessEvent] = Set(PExited, PKill, PStop)

  // PoolStops, and the pool's stand-in: it stops the host at most once.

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
