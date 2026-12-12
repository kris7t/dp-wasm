/** What `HostSession` assumes the job asks of it: each lease once, by its number (not negative); a give-up only of a lease asked, once; a disposal of a lease asked, at most twice; to stop the host, once. */
module job_requests {
  import messages.* from "./messages"

  type JobRequestsState = { asked: Set[int], gaveUp: Set[int], disposedOnce: Set[int], disposedTwice: Set[int], stopped: bool }

  pure val init: JobRequestsState = { asked: Set(), gaveUp: Set(), disposedOnce: Set(), disposedTwice: Set(), stopped: false }

  pure def accepts_jobIn(e: JobRequestsState, m: SMsg): bool = match m {
    | SLease(r) => r >= 0 and not(e.asked.contains(r))
    | SGiveUp(r) => e.asked.contains(r) and not(e.gaveUp.contains(r))
    | SDispose(r) => e.asked.contains(r) and not(e.disposedTwice.contains(r))
    | SStop => not(e.stopped)
    | _ => false
  }

  pure def receive_jobIn(e: JobRequestsState, m: SMsg): JobRequestsState = match m {
    | SLease(r) => { ...e, asked: e.asked.union(Set(r)) }
    | SGiveUp(r) => { ...e, gaveUp: e.gaveUp.union(Set(r)) }
    | SDispose(r) =>
      if (e.disposedOnce.contains(r)) { ...e, disposedTwice: e.disposedTwice.union(Set(r)) }
      else { ...e, disposedOnce: e.disposedOnce.union(Set(r)) }
    | SStop => { ...e, stopped: true }
    | _ => e
  }
}
