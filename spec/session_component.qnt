/**
 * `HostSession` (packages/core/src/remote/session.ts) as a concrete part
 * (see "Parts are state machines" in docs/formal-verification.md):
 * `host_session.qnt`'s steps, which the replay checks the code against,
 * behind the ports the code has. What it posts to itself is a queue of its
 * own, read by a step of its own; so are the channel's close handlers, once
 * it closed. With ghosts of what it sent the host, and of the leases the
 * job gave up.
 */
module session_component {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import host_session.* from "./host_session"

  type SessionState = {
    s: Session,
    /** The channel is closed: nothing more is sent, or read. */
    chanClosed: bool,
    /** What it posted to itself, in order. */
    own: List[SMsg],
    /** Ghost: the VMs it asked the host to lease, and to dispose of, the last asked, and whether it ended its stream. */
    leased: Set[int],
    disposed: Set[int],
    lastLeased: int,
    endSent: bool,
    /** Ghost: the leases the job gave up. */
    gaveUp: Set[int],
  }

  type SessionOut = { toHost: List[ToHostFrame], toJob: List[JMsg] }

  type SessionResult = { s: SessionState, out: SessionOut }

  /** A step of its own: reading what it posted to itself, or the channel's close handlers. */
  type SessionPick = ReadOwn | RunEnded

  type SessionLabel = OwnStep | EndedStep

  pure val init: SessionState = {
    s: {
      vms: Map(),
      nextId: 0,
      pending: List(),
      rejected: List(),
      ending: NoEnding,
      lostReported: false,
      closed: false,
      peerClosed: false,
      ended: false,
    },
    chanClosed: false,
    own: List(),
    leased: Set(),
    disposed: Set(),
    lastLeased: -1,
    endSent: false,
    gaveUp: Set(),
  }

  /** The session with a record for VM `nextId`, as `host_session.qnt`'s `sLease` expects. */
  pure def withNext(s: Session): Session =
    if (s.vms.keys().contains(s.nextId)) s else { ...s, vms: s.vms.put(s.nextId, noVm) }

  /** A step of `host_session.qnt`'s on message `m`, from `st`: its posts split, its requests framed, its close sent. */
  pure def stepOn(st: SessionState, m: SMsg): SessionResult = {
    val s0 = match m { | SLease(_) => withNext(st.s) | _ => st.s }
    val r = sessionReceive({ s: s0, posts: List(), sent: List(), chanClosed: st.chanClosed }, m)
    val toJob = r.posts.foldl(List(), (l, p) => match p { | ToJob(j) => l.append(j) | ToSession(_) => l })
    val own = r.posts.foldl(st.own, (l, p) => match p { | ToSession(x) => l.append(x) | ToJob(_) => l })
    val closing = r.chanClosed and not(st.chanClosed)
    val frames = r.sent.foldl(List(), (l, c) => l.append(ToHostMsg(c)))
    val leases = r.sent.foldl(st.leased, (acc, c) => match c { | Lease(id) => acc.union(Set(id)) | Dispose(_) => acc })
    val disposals = r.sent.foldl(st.disposed, (acc, c) => match c { | Dispose(id) => acc.union(Set(id)) | Lease(_) => acc })
    val last = r.sent.foldl(st.lastLeased, (acc, c) => match c { | Lease(id) => id | Dispose(_) => acc })
    {
      s: {
        s: r.s,
        chanClosed: r.chanClosed,
        own: own,
        leased: leases,
        disposed: disposals,
        lastLeased: last,
        endSent: st.endSent or closing,
        gaveUp: st.gaveUp,
      },
      out: { toHost: if (closing) frames.append(ToHostEnd) else frames, toJob: toJob },
    }
  }

  // ---------------------------------------------------------------------
  // Reading

  /** What the job asks. */
  pure def receive_jobIn(st: SessionState, m: SMsg): SessionResult = {
    val r = stepOn(st, m)
    match m { | SGiveUp(ref) => { ...r, s: { ...r.s, gaveUp: r.s.gaveUp.union(Set(ref)) } } | _ => r }
  }

  pure def accepts_jobIn(st: SessionState, m: SMsg): bool = true

  /**
   * A frame from the host. One over the bound kills the host, and closes
   * the channel, whose close handlers then run; the end of the host's
   * stream closes it too. Once the channel closed, frames are dropped
   * unread.
   */
  pure def receive_wire(st: SessionState, m: FromHostFrame): SessionResult =
    if (st.chanClosed) { s: st, out: { toHost: List(), toJob: List() } }
    else match m {
    | FromHostMsg(h) =>
      if (h == Oversized) {
        val killed = stepOn(st, SKill)
        { ...killed, s: { ...killed.s, chanClosed: true } }
      } else stepOn(st, SReceived(h))
    | FromHostEnd => { s: { ...st, chanClosed: true }, out: { toHost: List(), toJob: List() } }
  }

  pure def accepts_wire(st: SessionState, m: FromHostFrame): bool = true

  /** Its host process exited, or was killed. */
  pure def receive_process(st: SessionState, m: ProcessEvent): SessionResult = match m {
    | PExited => stepOn(st, SExited)
    | PKill => stepOn(st, SKill)
    | PStop => stepOn(st, SStop)
  }

  pure def accepts_process(st: SessionState, m: ProcessEvent): bool = true

  /** The pool stops the host. */
  pure def receive_pool(st: SessionState, m: ProcessEvent): SessionResult = stepOn(st, SStop)

  pure def accepts_pool(st: SessionState, m: ProcessEvent): bool = true

  // ---------------------------------------------------------------------
  // Its own steps

  pure def picks(st: SessionState): Set[SessionPick] = Set(ReadOwn, RunEnded)

  pure def can(st: SessionState, p: SessionPick): bool = match p {
    | ReadOwn => st.own.length() > 0
    | RunEnded => st.chanClosed and not(st.s.ended)
  }

  pure def step(st: SessionState, p: SessionPick): SessionResult = match p {
    | ReadOwn => stepOn({ ...st, own: st.own.tail() }, st.own.head())
    | RunEnded => stepOn(st, SEnded)
  }

  pure def label(p: SessionPick): SessionLabel = match p { | ReadOwn => OwnStep | RunEnded => EndedStep }

  pure def final(st: SessionState): bool = st.s.ended and st.own.length() == 0
}
