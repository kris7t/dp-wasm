/**
 * Properties of what a session tells the job, as a concrete observer of the
 * job's requests as it sends them, what the session tells it, and the ends
 * of the channel's two streams. Each property is per lease (`P(o, v)`), and
 * holds of the session if it holds of every lease.
 *
 * - `noBreach`: a lease is answered once, and its VM's end reported once,
 *   only of a lease asked; nothing is told of no lease there could be, nor
 *   anything a session doesn't tell.
 * - `lostOnce`: the host is told lost once, and not once the job stopped
 *   it.
 * - Progress (`unanswered`, `unended`): a lease given up, or asked once
 *   the channel closed, is answered; once the channel closed, the end of
 *   each lease's VM is reported.
 */
module job_port_observer {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"

  type JobPortState = {
    asked: Set[int],
    gaveUp: Set[int],
    answered: Set[int],
    exited: Set[int],
    /** Leases told of in a batch of failed requests. */
    rejected: Set[int],
    /** Leases something told of broke the protocol. */
    breached: Set[int],
    /** Something told of no lease, or not a session's to tell. */
    garbled: bool,
    stopAsked: bool,
    lost: bool,
    /** Told lost again, or once stopped. */
    lostBadly: bool,
    closed: bool,
  }

  pure val init: JobPortState = {
    asked: Set(),
    gaveUp: Set(),
    answered: Set(),
    exited: Set(),
    rejected: Set(),
    breached: Set(),
    garbled: false,
    stopAsked: false,
    lost: false,
    lostBadly: false,
    closed: false,
  }

  pure def add(s: Set[int], r: int): Set[int] = s.union(Set(r))

  pure def sent_jobToSession(o: JobPortState, m: SMsg): JobPortState = match m {
    | SLease(r) => { ...o, asked: add(o.asked, r) }
    | SGiveUp(r) => { ...o, gaveUp: add(o.gaveUp, r) }
    | SStop => { ...o, stopAsked: true }
    | _ => o
  }

  pure def answer(o: JobPortState, r: int): JobPortState =
    if (r < 0) { ...o, garbled: true }
    else {
      ...o,
      answered: add(o.answered, r),
      breached: if (not(o.asked.contains(r)) or o.answered.contains(r)) add(o.breached, r) else o.breached,
    }

  pure def exit(o: JobPortState, r: int): JobPortState =
    if (r < 0) { ...o, garbled: true }
    else {
      ...o,
      exited: add(o.exited, r),
      breached: if (not(o.asked.contains(r)) or o.exited.contains(r)) add(o.breached, r) else o.breached,
    }

  pure def rejection(o: JobPortState, x: Rejection): JobPortState = match x {
    | RFailed(f) => { ...answer(o, f.id), rejected: add(o.rejected, f.id) }
    | RExited(e) => { ...exit(o, e.id), rejected: add(o.rejected, e.id) }
  }

  /** A batch with a rejection about no lease there could be is garbled as a whole. */
  pure def rejections(o: JobPortState, l: List[Rejection]): JobPortState =
    if (l.foldl(false, (b, x) => b or match x { | RFailed(f) => f.id < 0 | RExited(e) => e.id < 0 })) { ...o, garbled: true }
    else l.foldl(o, (y, x) => rejection(y, x))

  pure def sent_sessionToJob(o: JobPortState, m: JMsg): JobPortState = match m {
    | JLeased(r) => answer(o, r)
    | JLeaseFailed(f) => answer(o, f.id)
    | JExited(e) => exit(o, e.id)
    | JRejected(l) => rejections(o, l)
    | JHostLost => { ...o, lost: true, lostBadly: o.lostBadly or o.lost or o.stopAsked }
    | _ => { ...o, garbled: true }
  }

  pure def sent_c2h(o: JobPortState, m: ToHostFrame): JobPortState = if (m == ToHostEnd) { ...o, closed: true } else o

  pure def read_h2c(o: JobPortState, m: FromHostFrame): JobPortState = if (m == FromHostEnd) { ...o, closed: true } else o

  pure def noBreach(o: JobPortState, v: int): bool = not(o.garbled) and not(o.breached.contains(v))

  pure def lostOnce(o: JobPortState, v: int): bool = not(o.lostBadly)

  pure def unanswered(o: JobPortState, v: int): bool =
    o.asked.contains(v) and not(o.answered.contains(v)) and (o.gaveUp.contains(v) or o.closed)

  pure def unended(o: JobPortState, v: int): bool = o.asked.contains(v) and not(o.exited.contains(v)) and o.closed
}
