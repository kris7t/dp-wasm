/** `FromJob` (`job_requests`) in the `by_lease` abstraction: of one lease, asked once; given up once, only if asked; disposed of at most twice, only if asked; the host stopped once. */
module by_lease_job_requests {
  import by_lease_messages.* from "./by_lease_messages"

  type ByLeaseJobRequestsState = { asked: bool, gaveUp: bool, disposedOnce: bool, disposedTwice: bool, stopped: bool }

  pure val init: ByLeaseJobRequestsState = { asked: false, gaveUp: false, disposedOnce: false, disposedTwice: false, stopped: false }

  pure def accepts_jobIn(e: ByLeaseJobRequestsState, m: JobAsk): bool = match m {
    | AskLease => not(e.asked)
    | AskGiveUp => e.asked and not(e.gaveUp)
    | AskDispose => e.asked and not(e.disposedTwice)
    | AskStop => not(e.stopped)
    | AskInvalid => false
  }

  pure def receive_jobIn(e: ByLeaseJobRequestsState, m: JobAsk): ByLeaseJobRequestsState = match m {
    | AskLease => { ...e, asked: true }
    | AskGiveUp => { ...e, gaveUp: true }
    | AskDispose => if (e.disposedOnce) { ...e, disposedTwice: true } else { ...e, disposedOnce: true }
    | AskStop => { ...e, stopped: true }
    | AskInvalid => e
  }
}
