/**
 * The messages of the `by_lease` abstraction (see "Concrete and abstract"
 * in docs/formal-verification.md), as one lease `v` of the job sees them.
 */
module by_lease_messages {
  import vm.* from "./vm"
  import messages.* from "./messages"

  /** What the job asks about `v`, or of every lease (the stop); one it can't ask (of no lease there could be), which every lease sees. */
  type JobAsk = AskLease | AskGiveUp | AskDispose | AskStop | AskInvalid

  /** What a batch of requests failed as the channel closed meant for `v`: its lease's failure, and its VM's end, in the order sent. */
  type LeaseRejections = { leases: List[Failure], exits: List[Reason] }

  /** What the session tells the job about `v`, or about every lease (the host's loss); one it can't tell, which every lease sees. */
  type JobTold =
    | ToldLeased
    | ToldFailed(Failure)
    | ToldExited(Reason)
    | ToldRejected(LeaseRejections)
    | ToldLost
    | ToldOther

  /** A request to the host, about some VM (which `v` can't tell is its own), or the end of the stream. */
  type HostAsked = AskedVm | AskedEnd

  /** A frame from the host, about anything, or the end of its stream. */
  type HostTold = HeardFrame | HeardEnd
}
