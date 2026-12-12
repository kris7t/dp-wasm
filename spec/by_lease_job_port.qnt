/** What a session tells the job (`job_port_observer`) in the `by_lease` abstraction: of one lease, and of what is to every lease. */
module by_lease_job_port {
  import vm.* from "./vm"
  import messages.* from "./messages"
  import by_lease_messages.* from "./by_lease_messages"

  type ByLeaseJobPortState = {
    asked: bool,
    gaveUp: bool,
    answered: bool,
    exited: bool,
    rejected: bool,
    breached: bool,
    stopAsked: bool,
    lost: bool,
    lostBadly: bool,
    closed: bool,
  }

  pure val init: ByLeaseJobPortState = {
    asked: false,
    gaveUp: false,
    answered: false,
    exited: false,
    rejected: false,
    breached: false,
    stopAsked: false,
    lost: false,
    lostBadly: false,
    closed: false,
  }

  pure def sent_jobToSession(o: ByLeaseJobPortState, m: JobAsk): ByLeaseJobPortState = match m {
    | AskLease => { ...o, asked: true }
    | AskGiveUp => { ...o, gaveUp: true }
    | AskStop => { ...o, stopAsked: true }
    | _ => o
  }

  pure def answer(o: ByLeaseJobPortState): ByLeaseJobPortState =
    { ...o, answered: true, breached: o.breached or not(o.asked) or o.answered }

  pure def exit(o: ByLeaseJobPortState): ByLeaseJobPortState =
    { ...o, exited: true, breached: o.breached or not(o.asked) or o.exited }

  pure def sent_sessionToJob(o: ByLeaseJobPortState, m: JobTold): ByLeaseJobPortState = match m {
    | ToldLeased => answer(o)
    | ToldFailed(_) => answer(o)
    | ToldExited(_) => exit(o)
    | ToldRejected(x) => {
      val o1 = x.leases.foldl(o, (y, _) => answer(y))
      { ...x.exits.foldl(o1, (y, _) => exit(y)), rejected: true }
    }
    | ToldLost => { ...o, lost: true, lostBadly: o.lostBadly or o.lost or o.stopAsked }
    | ToldOther => { ...o, breached: true }
  }

  pure def sent_c2h(o: ByLeaseJobPortState, m: HostAsked): ByLeaseJobPortState = if (m == AskedEnd) { ...o, closed: true } else o

  pure def read_h2c(o: ByLeaseJobPortState, m: HostTold): ByLeaseJobPortState = if (m == HeardEnd) { ...o, closed: true } else o

  pure def noBreach(o: ByLeaseJobPortState): bool = not(o.breached)

  pure def lostOnce(o: ByLeaseJobPortState): bool = not(o.lostBadly)

  pure def unanswered(o: ByLeaseJobPortState): bool = o.asked and not(o.answered) and (o.gaveUp or o.closed)

  pure def unended(o: ByLeaseJobPortState): bool = o.asked and not(o.exited) and o.closed

  // Witnesses: each must be violated.

  pure def noAnswer(o: ByLeaseJobPortState): bool = not(o.answered)

  pure def noRejection(o: ByLeaseJobPortState): bool = not(o.rejected)

  pure def notLost(o: ByLeaseJobPortState): bool = not(o.lost)
}
