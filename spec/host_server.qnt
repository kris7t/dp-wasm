/**
 * `HostServer` (packages/core/src/remote/server.ts) as a concrete part (see
 * "Parts are state machines" in docs/formal-verification.md): `host.qnt`'s
 * steps, which the replay checks the code against, behind the ports of the
 * channel to the coordinator and of its process's exit; with ghosts of the
 * disposals it confirmed, and of the leases it refused at once (one of a VM
 * already done, or of an id below one seen, leaves no other trace).
 */
module host_server {
  import vm.* from "./vm"
  import wire.* from "./wire"
  import messages.* from "./messages"
  import host.* from "./host"

  type HostServerOut = { replies: List[FromHostFrame], exit: List[ProcessEvent] }

  type HostServerState = { h: Host, confirmed: Set[int], refused: Set[int] }

  type HostServerResult = { s: HostServerState, out: HostServerOut }

  /** A step of its own: an event of a VM. (`NoStep`: Apalache refuses a sum type of one variant.) */
  type HostServerLabel = VmStep({ id: int, v: VmEvent }) | NoStep

  pure val init: HostServerState = { h: { recs: Map(), lastId: -1, exited: false }, confirmed: Set(), refused: Set() }

  /** The record of VM `id`, as never leased if it has none. */
  pure def recAt(h: Host, id: int): HRec = if (h.recs.keys().contains(id)) h.recs.get(id) else noRec

  /** The host with a record for VM `id`, as `host.qnt`'s steps expect. */
  pure def withRec(h: Host, id: int): Host = if (h.recs.keys().contains(id)) h else { ...h, recs: h.recs.put(id, noRec) }

  /** The ids of the disposals `out` confirms. */
  pure def confirms(out: List[H2C]): Set[int] =
    out.foldl(Set(), (ids, m) => match m { | DisposeOk(id) => ids.union(Set(id)) | _ => ids })

  /** The ids of the leases `out` refuses. */
  pure def refuses(out: List[H2C]): Set[int] =
    out.foldl(Set(), (ids, m) => match m { | LeaseErr(id) => ids.union(Set(id)) | _ => ids })

  /** A step of `host.qnt`'s, from `st`. */
  pure def sent(st: HostServerState, hs: HS): HostServerResult = {
    s: { h: hs.h, confirmed: st.confirmed.union(confirms(hs.out)), refused: st.refused.union(refuses(hs.out)) },
    out: { replies: hs.out.foldl(List(), (l, m) => l.append(FromHostMsg(m))), exit: List() },
  }

  /** It reads a request; the end of the coordinator's stream closes it, and its process exits. */
  pure def receive_requests(st: HostServerState, m: ToHostFrame): HostServerResult = match m {
    | ToHostMsg(c) =>
      val id = match c { | Lease(x) => x | Dispose(x) => x }
      sent(st, serve(withRec(st.h, id), c))
    | ToHostEnd => { s: { ...st, h: hostEof(st.h).h }, out: { replies: List(FromHostEnd), exit: List(PExited) } }
  }

  /** It reads nothing once its process exited. */
  pure def accepts_requests(st: HostServerState, m: ToHostFrame): bool = not(st.h.exited)

  /** A step of its own: an event of VM `id`, and, for a lease settling, whether the VM booted. */
  type HostServerPick = { id: int, v: VmEvent, booted: bool }

  pure def picks(st: HostServerState): Set[HostServerPick] =
    tuples(st.h.recs.keys(), VM_EVENTS, Set(false, true)).map(((i, ev, b)) => { id: i, v: ev, booted: b })

  pure def can(st: HostServerState, p: HostServerPick): bool = {
    val e = recAt(st.h, p.id)
    not(st.h.exited) and match p.v {
      | CreateVm => e.phase == HPending and e.vm == HNoVm and not(p.booted)
      | SettleLease => e.phase == HPending and (p.booted implies (e.vm == HBooting or e.vm == HStopping))
      | VmEnds(_) => vmLive(e.vm) and not(p.booted)
      | VmStopped => e.vm == HStopping and not(p.booted)
    }
  }

  pure def step(st: HostServerState, p: HostServerPick): HostServerResult = sent(st, match p.v {
    | CreateVm => createVm(st.h, p.id)
    | SettleLease => if (p.booted) bootOk(st.h, p.id) else bootReject(st.h, p.id)
    | VmEnds(r) => vmExit(st.h, p.id, r)
    | VmStopped => vmExit(st.h, p.id, Disposed)
  })

  pure def label(p: HostServerPick): HostServerLabel = VmStep({ id: p.id, v: p.v })

  pure def final(st: HostServerState): bool = st.h.exited
}
