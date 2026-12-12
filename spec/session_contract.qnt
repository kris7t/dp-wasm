/**
 * The contract of `HostSession` (see "Verifying the system by parts" in
 * docs/formal-verification.md), indexed by lease: a shared state, and a
 * view per lease, over its ports (from the job, from the host, from its
 * process and pool; to the job, and to the host).
 *
 * Toward the host: it asks for a lease's VM once, and only of a lease the
 * job asked of it; it disposes of each VM it asked for at most once; it
 * ends its stream once, and sends nothing after.
 *
 * Toward the job: it reports a lease's outcome once, only of a lease asked,
 * and hands one out only if the host granted its VM; it reports a VM's end
 * once, only of a lease asked; it reports the host lost once.
 *
 * Progress: a lease asked is answered once the host answered it, the job
 * gave it up, the host's stream ended, or the session ended its own; so, if
 * the host answers each request, or the session ends its stream, each
 * lease is answered.
 */
module session_contract {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"

  type SessionView = {
    asked: bool,
    answered: bool,
    exitReported: bool,
    givenUp: bool,
    granted: bool,
    refused: bool,
    leaseSent: bool,
    disposeSent: bool,
  }

  type SessionViewShared = { closed: bool, hostEnded: bool, lostReported: bool }

  pure val sessionViewInit: SessionView = {
    asked: false,
    answered: false,
    exitReported: false,
    givenUp: false,
    granted: false,
    refused: false,
    leaseSent: false,
    disposeSent: false,
  }

  pure val sessionViewSharedInit: SessionViewShared = { closed: false, hostEnded: false, lostReported: false }


  // Inputs

  pure def viewJob(v: SessionView, m: JobToSession): SessionView = match m {
    | JsLease => { ...v, asked: true }
    | JsGiveUp => { ...v, givenUp: true }
    | _ => v
  }

  /** The host's answer to the lease it was asked for: the first one counts; any other, from a compromised host, nothing. */
  pure def viewHost(v: SessionView, m: FromHostP): SessionView =
    if (not(v.leaseSent) or v.granted or v.refused) v
    else match m {
      | VmLeaseOk => { ...v, granted: true }
      | VmLeaseErr => { ...v, refused: true }
      | _ => v
    }

  pure def viewHostGlobal(g: SessionViewShared, m: FromHostP): SessionViewShared =
    if (m == HostEnd) { ...g, hostEnded: true } else g

  // Outputs toward the host

  pure def mayAsk(g: SessionViewShared, v: SessionView, m: ToHostP): bool =
    not(g.closed) and match m {
      | VmLease => v.asked and not(v.leaseSent)
      | VmDispose => v.leaseSent and not(v.disposeSent)
      | CoordinatorEnd => false
    }

  pure def askedHost(v: SessionView, m: ToHostP): SessionView = match m {
    | VmLease => { ...v, leaseSent: true }
    | VmDispose => { ...v, disposeSent: true }
    | CoordinatorEnd => v
  }

  pure def mayEndStream(g: SessionViewShared, m: ToHostP): bool = m == CoordinatorEnd and not(g.closed)

  pure def streamEnded(g: SessionViewShared, m: ToHostP): SessionViewShared = { ...g, closed: true }

  // Outputs toward the job

  pure def mayTell(g: SessionViewShared, v: SessionView, m: SessionToJob): bool = match m {
    | SjLeased => v.asked and not(v.answered) and v.granted
    | SjLeaseFailed(_) => v.asked and not(v.answered)
    | SjRejectedLease(_) => v.asked and not(v.answered)
    | SjExited(_) => v.asked and not(v.exitReported)
    | SjRejectedExit(_) => v.asked and not(v.exitReported)
    | SjHostLost => false
  }

  pure def told(v: SessionView, m: SessionToJob): SessionView = match m {
    | SjLeased => { ...v, answered: true }
    | SjLeaseFailed(_) => { ...v, answered: true }
    | SjRejectedLease(_) => { ...v, answered: true }
    | SjExited(_) => { ...v, exitReported: true }
    | SjRejectedExit(_) => { ...v, exitReported: true }
    | SjHostLost => v
  }

  pure def mayTellGlobal(g: SessionViewShared, m: SessionToJob): bool = m == SjHostLost and not(g.lostReported)

  pure def toldGlobal(g: SessionViewShared, m: SessionToJob): SessionViewShared = { ...g, lostReported: true }

  // Progress: each lease asked is answered, once it is due.

  type SessionStep = AnswerJob | AnswerJobAgain

  pure val SESSION_STEPS: Set[SessionStep] = Set(AnswerJob)

  pure def sessionPending(g: SessionViewShared, v: SessionView, k: SessionStep): bool =
    v.asked and not(v.answered) and (v.granted or v.refused or v.givenUp or g.hostEnded or g.closed)

  /** A lease's answer: its failure is always allowed. */
  pure def sessionAnswers(g: SessionViewShared, v: SessionView, k: SessionStep): Set[SessionToJob] =
    Set(SjLeased, SjLeaseFailed(FLost)).filter(m => mayTell(g, v, m))
}
