/-! The session's model (`session_component`, over `host_session`): lemmas about what each of its
primitives does to the part of the state that refinement proofs read. `parts.mjs` puts this into every
module that reads `session_component`.

That part is the session's skeleton (`Skel`): which VMs exist, of which leases, whether each is being
disposed of, each lease's VM id, the next id, the requests waiting and failed, and the channel's flags. A VM's lease and exit, how the
session ends, and what it told the job, are not in it, and most of the session's work is on those. -/

-- A lease's VM is read through `vmIdOf_mem`, `vmIdOf_congr` and the lemmas after them.
attribute [-simp] «host_session::vmIdOf»

/-- Sessions `a` and `b` have the same skeleton. -/
structure Skel (a b : Session) : Prop where
  keys : ∀ k, k ∈ a.vms ↔ k ∈ b.vms
  disposing : ∀ k, (Quint.Map.get a.vms k).disposing = (Quint.Map.get b.vms k).disposing
  ref : ∀ k, (Quint.Map.get a.vms k).ref = (Quint.Map.get b.vms k).ref
  nextId : a.nextId = b.nextId
  pending : a.pending = b.pending
  rejected : a.rejected = b.rejected
  closed : a.closed = b.closed
  peerClosed : a.peerClosed = b.peerClosed
  ended : a.ended = b.ended
  ids : a.ids = b.ids

theorem Skel.rfl' (a : Session) : Skel a a :=
  ⟨fun _ => .rfl, fun _ => rfl, fun _ => rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩

theorem Skel.trans {a b c : Session} (h₁ : Skel a b) (h₂ : Skel b c) : Skel a c :=
  ⟨fun k => (h₁.keys k).trans (h₂.keys k),
    fun k => (h₁.disposing k).trans (h₂.disposing k), fun k => (h₁.ref k).trans (h₂.ref k),
    h₁.nextId.trans h₂.nextId, h₁.pending.trans h₂.pending,
    h₁.rejected.trans h₂.rejected, h₁.closed.trans h₂.closed, h₁.peerClosed.trans h₂.peerClosed,
    h₁.ended.trans h₂.ended, h₁.ids.trans h₂.ids⟩

/-- An update of a VM's record that keeps whether it is being disposed of keeps every VM's. -/
theorem disposing_setBy (m : Std.ExtTreeMap Int SVm compare) (i k : Int) (f : SVm → SVm)
    (hf : ∀ x, (f x).disposing = x.disposing) :
    (Quint.Map.get (Quint.Map.setBy m i f) k).disposing = (Quint.Map.get m k).disposing := by
  rw [Quint.Map.get_setBy]
  split
  · rename_i h; rw [hf, h]
  · rfl

/-- So does one that keeps its lease's ref. -/
theorem ref_setBy (m : Std.ExtTreeMap Int SVm compare) (i k : Int) (f : SVm → SVm)
    (hf : ∀ x, (f x).ref = x.ref) :
    (Quint.Map.get (Quint.Map.setBy m i f) k).ref = (Quint.Map.get m k).ref := by
  rw [Quint.Map.get_setBy]
  split
  · rename_i h; rw [hf, h]
  · rfl

/-- Any field an update keeps, it keeps of every VM. -/
theorem field_setBy {α : Type} (g : SVm → α) (m : Std.ExtTreeMap Int SVm compare) (i k : Int) (f : SVm → SVm)
    (hf : ∀ x, g (f x) = g x) : g (Quint.Map.get (Quint.Map.setBy m i f) k) = g (Quint.Map.get m k) := by
  rw [Quint.Map.get_setBy]
  split
  · rename_i h; rw [hf, h]
  · rfl

/-- Updating a VM it has, keeping whether it is being disposed of, and its lease. -/
theorem skel_updVm (st : SS) (id : Int) (f : SVm → SVm) (hk : id ∈ st.s.vms)
    (hf : ∀ x, (f x).disposing = x.disposing) (hr : ∀ x, (f x).ref = x.ref) :
    Skel («host_session::updVm» st id f).s st.s where
  keys k := by
    simp only [«host_session::updVm», Quint.Map.mem_setBy]
    exact ⟨fun h => h.elim (fun e => e ▸ hk) (fun h => h), Or.inr⟩
  disposing k := disposing_setBy _ _ _ _ hf
  ref k := ref_setBy _ _ _ _ hr
  nextId := rfl
  pending := rfl
  rejected := rfl
  closed := rfl
  peerClosed := rfl
  ended := rfl
  ids := rfl

theorem skel_post (st : SS) (m : Msg) : («host_session::post» st m).s = st.s := rfl

theorem mem_vmIds {s : Session} {id : Int} (h : id ∈ «host_session::vmIds» s) : id ∈ s.vms := by
  simp [«host_session::vmIds»] at h; exact h.1

theorem skel_markExited (st : SS) (id : Int) (r : Reason) (b : Bool) :
    Skel («host_session::markExited» st id r b).s st.s := by
  unfold «host_session::markExited»
  split
  · exact Skel.rfl' _
  · rename_i h
    simp only [Bool.or_eq_true, Bool.not_eq_true', not_or, Bool.not_eq_false] at h
    have hk : id ∈ st.s.vms := mem_vmIds (by simpa using h.1)
    split <;> (try rw [skel_post]) <;> exact skel_updVm _ _ _ hk (fun _ => rfl) (fun _ => rfl)

theorem skel_refuseLease (st : SS) (id : Int) (f : Failure) (hk : id ∈ st.s.vms) :
    Skel («host_session::refuseLease» st id f).s st.s := by
  unfold «host_session::refuseLease»; rw [skel_post]; exact skel_updVm _ _ _ hk (fun _ => rfl) (fun _ => rfl)

theorem skel_reportLost (st : SS) : Skel («host_session::reportLost» st).s st.s := by
  unfold «host_session::reportLost»
  split
  · exact Skel.rfl' _
  · rw [skel_post]; exact ⟨fun _ => .rfl, fun _ => rfl, fun _ => rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩

/-! What closing the channel, failing a request, and sending one do, field by field. -/

theorem close_eq (st : SS) : «host_session::close» st =
    if st.s.closed = true then st
    else { st with s := { st.s with closed := true }, chanClosed := true } := by
  unfold «host_session::close»; split <;> rfl

theorem reject_eq (st : SS) (req : Req) : «host_session::reject» st req =
    { st with s := { st.s with rejected := st.s.rejected ++ [req] },
              posts := if st.s.rejected = [] then st.posts ++ [.ToSession .SSettle] else st.posts } := by
  unfold «host_session::reject» «host_session::post»
  by_cases h : st.s.rejected = [] <;> simp [h, Quint.List.length_eq]

/-- Failing the requests `l` in turn: they join the failed ones, and `settle` is posted once, with the
first. -/
theorem foldl_reject (l : List Req) : ∀ st : SS,
    Quint.List.foldl l st (fun x req => «host_session::reject» x req) =
      { st with s := { st.s with rejected := st.s.rejected ++ l },
                posts := if st.s.rejected = [] ∧ l ≠ [] then st.posts ++ [.ToSession .SSettle] else st.posts } := by
  induction l with
  | nil => intro st; simp [Quint.List.foldl]
  | cons req l ih =>
    intro st
    simp only [Quint.List.foldl, List.foldl] at ih ⊢
    rw [ih, reject_eq]
    by_cases h : st.s.rejected = [] <;> simp [h]

theorem stopPeer_eq (st : SS) : «host_session::stopPeer» st =
    if st.s.peerClosed = true then st
    else { st with s := { st.s with peerClosed := true, pending := [],
                                    rejected := st.s.rejected ++ st.s.pending },
                   posts := if st.s.rejected = [] ∧ st.s.pending ≠ [] then st.posts ++ [.ToSession .SSettle]
                            else st.posts } := by
  unfold «host_session::stopPeer»
  split
  · rfl
  · simp only []
    rw [foldl_reject]

theorem send_eq (st : SS) (m : C2H) : «host_session::send» st m =
    if st.chanClosed = true then «host_session::close» («host_session::stopPeer» st)
    else { st with sent := st.sent ++ [m] } := by
  unfold «host_session::send» «host_session::closePeer»; split <;> rfl

theorem request_eq (st : SS) (req : Req) (m : C2H) : «host_session::request» st req m =
    if st.s.peerClosed = true then «host_session::reject» st req
    else «host_session::send» { st with s := { st.s with pending := st.s.pending ++ [req] } } m := by
  unfold «host_session::request»; split <;> rfl

-- Read through the equations above, not unfolded.
attribute [-simp] «host_session::reject» «host_session::stopPeer» «host_session::close» «host_session::send»
  «host_session::request»

/-- `stopPeer`, field by field: every request waiting fails, `settle` posted with the first, once. -/
theorem stopPeer_nf (z : SS) : «host_session::stopPeer» z =
    { z with s := { z.s with peerClosed := true,
                             pending := if z.s.peerClosed = true then z.s.pending else [],
                             rejected := if z.s.peerClosed = true then z.s.rejected else z.s.rejected ++ z.s.pending },
             posts := if z.s.peerClosed = false ∧ z.s.rejected = [] ∧ z.s.pending ≠ [] then
               z.posts ++ [.ToSession .SSettle] else z.posts } := by
  obtain ⟨cc, posts, ⟨closed, ended, ending, ids, lr, nextId, pc, pending, rejected, vms⟩, sent⟩ := z
  rw [stopPeer_eq]
  cases pc <;> by_cases hr : rejected = [] <;> by_cases hp : pending = [] <;> simp [hr, hp]

/-- `end`, field by field: how the host ends recorded unless decided before, its loss told once, and the
session and its channel closed. -/
theorem end_nf (x : SS) (e : Ending) : «host_session::end» x e =
    { s := { x.s with ending := if x.s.ending = .NoEnding then e else x.s.ending,
                      lostReported := x.s.lostReported || decide ((if x.s.ending = .NoEnding then e else x.s.ending) = .Lost),
                      closed := true },
      posts := if x.s.lostReported = false ∧ (if x.s.ending = .NoEnding then e else x.s.ending) = .Lost then
        x.posts ++ [.ToJob .JHostLost] else x.posts,
      sent := x.sent,
      chanClosed := x.chanClosed || !x.s.closed } := by
  obtain ⟨cc, posts, ⟨closed, ended, ending, ids, lr, nextId, pc, pending, rejected, vms⟩, sent⟩ := x
  unfold «host_session::end» «host_session::reportLost» «host_session::post»
  rw [close_eq]
  cases ending <;> cases e <;> cases lr <;> cases closed <;> simp

/-- `request`, field by field: failed at once if the session is closing, failed with every request waiting
if the channel is closed, sent otherwise; `settle` posted with the first failure. -/
theorem request_nf (p : SS) (req : Req) (m : C2H) : «host_session::request» p req m =
    { s := { p.s with
        closed := p.s.closed || (!p.s.peerClosed && p.chanClosed),
        peerClosed := p.s.peerClosed || p.chanClosed,
        pending := if p.s.peerClosed = true then p.s.pending else if p.chanClosed = true then [] else p.s.pending ++ [req],
        rejected := if p.s.peerClosed = true then p.s.rejected ++ [req]
          else if p.chanClosed = true then p.s.rejected ++ (p.s.pending ++ [req]) else p.s.rejected },
      posts := if (p.s.peerClosed || p.chanClosed) = true ∧ p.s.rejected = [] then p.posts ++ [.ToSession .SSettle]
        else p.posts,
      sent := if (p.s.peerClosed || p.chanClosed) = true then p.sent else p.sent ++ [m],
      chanClosed := p.chanClosed } := by
  rw [request_eq]
  by_cases hpc : p.s.peerClosed = true
  · by_cases h : p.s.rejected = [] <;> simp [hpc, h, reject_eq]
  · have hpc' : p.s.peerClosed = false := by simpa using hpc
    by_cases hcc : p.chanClosed = true
    · by_cases hc : p.s.closed = true <;> by_cases h : p.s.rejected = [] <;>
        simp [hpc', hcc, hc, h, send_eq, stopPeer_eq, close_eq]
    · have hcc' : p.chanClosed = false := by simpa using hcc
      simp [hpc', hcc', send_eq]

/-! Finding a lease's VM, and steps the skeleton doesn't see. -/

theorem mem_vmIds_iff (s : Session) (w : Int) :
    w ∈ «host_session::vmIds» s ↔ w ∈ s.vms ∧ 0 ≤ w ∧ w < s.nextId := by
  simp [«host_session::vmIds»]

/-- A lease's VM: the one its entry names, if the session has it; -1 otherwise. -/
theorem vmIdOf_eq (s : Session) (r : Int) : «host_session::vmIdOf» s r =
    if r ∈ s.ids ∧ Quint.Map.get s.ids r ∈ «host_session::vmIds» s then Quint.Map.get s.ids r else -1 := by
  unfold «host_session::vmIdOf»
  simp only [Quint.Set.mem_eq_decide, Quint.Map.mem_keys, Bool.and_eq_true, decide_eq_true_eq]

theorem vmIdOf_of_mem {s : Session} {r : Int} (h : r ∈ s.ids) (hm : Quint.Map.get s.ids r ∈ «host_session::vmIds» s) :
    «host_session::vmIdOf» s r = Quint.Map.get s.ids r := by
  simp only [vmIdOf_eq, h, hm, and_self, ↓reduceIte]

theorem vmIdOf_of_not_mem {s : Session} {r : Int} (h : r ∉ s.ids) : «host_session::vmIdOf» s r = -1 := by
  simp only [vmIdOf_eq, h, false_and, ↓reduceIte]

/-- The VM of a lease is one the session has, or -1. -/
theorem vmIdOf_mem (s : Session) (r : Int) :
    «host_session::vmIdOf» s r = -1 ∨ «host_session::vmIdOf» s r ∈ «host_session::vmIds» s := by
  rw [vmIdOf_eq]
  split
  · rename_i h; exact .inr h.2
  · exact .inl rfl

/-- Sessions with the same entries and the same VMs find the same VM of each lease. -/
theorem vmIdOf_congr {a b : Session} (hi : a.ids = b.ids) (hv : ∀ w, w ∈ «host_session::vmIds» a ↔ w ∈ «host_session::vmIds» b)
    (r : Int) : «host_session::vmIdOf» a r = «host_session::vmIdOf» b r := by
  have hset : «host_session::vmIds» a = «host_session::vmIds» b := Std.ExtTreeSet.ext_mem hv
  unfold «host_session::vmIdOf»
  rw [hi, hset]

theorem Skel.vmIds {a b : Session} (h : Skel a b) (w : Int) :
    w ∈ «host_session::vmIds» a ↔ w ∈ «host_session::vmIds» b := by
  rw [mem_vmIds_iff, mem_vmIds_iff, h.keys, h.nextId]

theorem Skel.vmIdOf {a b : Session} (h : Skel a b) (r : Int) :
    «host_session::vmIdOf» a r = «host_session::vmIdOf» b r :=
  vmIdOf_congr h.ids h.vmIds r

/-- A step of `host_session.qnt`'s that the skeleton doesn't see: the same skeleton and channel, nothing
sent to the host, and posts only to the job. -/
structure Quiet (st r : SS) : Prop where
  skel : Skel r.s st.s
  chan : r.chanClosed = st.chanClosed
  sent : r.sent = st.sent
  posts : ∃ js : List JMsg, r.posts = st.posts ++ js.map Msg.ToJob

theorem Quiet.rfl' (st : SS) : Quiet st st := ⟨Skel.rfl' _, rfl, rfl, ⟨[], by simp⟩⟩

theorem Quiet.trans {a b c : SS} (h₁ : Quiet a b) (h₂ : Quiet b c) : Quiet a c := by
  obtain ⟨j₁, hj₁⟩ := h₁.posts
  obtain ⟨j₂, hj₂⟩ := h₂.posts
  exact ⟨h₂.skel.trans h₁.skel, h₂.chan.trans h₁.chan, h₂.sent.trans h₁.sent, ⟨j₁ ++ j₂, by simp [hj₂, hj₁]⟩⟩

theorem quiet_refuseLease (st : SS) (id : Int) (f : Failure) (hk : id ∈ st.s.vms) :
    Quiet st («host_session::refuseLease» st id f) :=
  ⟨skel_refuseLease st id f hk, rfl, rfl,
    ⟨[.JLeaseFailed { failure := f, id := («host_session::vmOf» st.s id).ref }], rfl⟩⟩

theorem quiet_markExited (st : SS) (id : Int) (r : Reason) (b : Bool) :
    Quiet st («host_session::markExited» st id r b) := by
  refine ⟨skel_markExited st id r b, ?_, ?_, ?_⟩ <;> unfold «host_session::markExited» <;> split <;>
    (try split) <;> simp [«host_session::post», «host_session::updVm»]; exact ⟨[_], rfl⟩

theorem quiet_sGiveUp (st : SS) (r : Int) : Quiet st («host_session::sGiveUp» st r) := by
  unfold «host_session::sGiveUp»
  dsimp only
  split
  · rename_i h
    simp only [Bool.and_eq_true, decide_eq_true_eq] at h
    rcases vmIdOf_mem st.s r with h1 | h1
    · omega
    · exact quiet_refuseLease _ _ _ (mem_vmIds h1)
  · exact Quiet.rfl' _

/-- Posts to the job leave the session's posts to itself as they were. -/
theorem foldl_toJob {β : Type} (f : β → Msg → β) (hf : ∀ l j, f l (.ToJob j) = l) (js : List JMsg) :
    ∀ acc, List.foldl f acc (js.map Msg.ToJob) = acc := by
  induction js with
  | nil => intro; rfl
  | cons j js ih => intro acc; simp only [List.map, List.foldl, hf]; exact ih acc

/-- `stepOn`, given what `host_session.qnt`'s step `r` did: its posts split, its requests framed and
recorded, its close sent. -/
def stepOnWith (st : SessionState) (r : SS) : SessionResult :=
  let toJob := Quint.List.foldl r.posts [] fun l p => match p with | .ToJob j => l ++ [j] | .ToSession _ => l
  let own := Quint.List.foldl r.posts st.own fun l p => match p with | .ToSession x => l ++ [x] | .ToJob _ => l
  let closing := r.chanClosed && !st.chanClosed
  let frames := Quint.List.foldl r.sent [] fun l c => l ++ [ToHostFrame.ToHostMsg c]
  let leases := Quint.List.foldl r.sent st.leased fun acc c =>
    match c with | .Lease id => Quint.Set.union acc (Quint.Set.ofList [id]) | .Dispose _ => acc
  let disposals := Quint.List.foldl r.sent st.disposed fun acc c =>
    match c with | .Dispose id => Quint.Set.union acc (Quint.Set.ofList [id]) | .Lease _ => acc
  { out := { toHost := if closing = true then frames ++ [ToHostFrame.ToHostEnd] else frames, toJob := toJob },
    s := { chanClosed := r.chanClosed, disposed := disposals, endSent := st.endSent || closing,
           gaveUp := st.gaveUp, leased := leases, own := own, s := r.s } }

/-- The session's input, as `stepOn` gives it to `host_session.qnt`'s step. -/
def input (st : SessionState) (s : Session) : SS := { s := s, posts := [], sent := [], chanClosed := st.chanClosed }

/-- The same, of a session and whether the channel is closed. -/
def input' (s : Session) (c : Bool) : SS := { s := s, posts := [], sent := [], chanClosed := c }

theorem stepOn_eq (st : SessionState) (m : SMsg) (hm : ∀ r, m ≠ .SLease r) :
    «session_component::stepOn» st m = stepOnWith st («host_session::sessionReceive» (input st st.s) m) := by
  unfold «session_component::stepOn»
  split
  · rename_i r; exact absurd rfl (hm r)
  · rfl

theorem stepOn_lease (st : SessionState) (r : Int) :
    «session_component::stepOn» st (.SLease r) =
      stepOnWith st («host_session::sessionReceive» (input st («session_component::withNext» st.s)) (.SLease r)) :=
  rfl


theorem stepOnWith_quiet' (st : SessionState) (s : Session) (r : SS) (hq : Quiet (input st s) r) :
    (stepOnWith st r).s = { st with s := r.s } ∧ (stepOnWith st r).out.toHost = [] := by
  obtain ⟨_, hc, hsent, js, hp⟩ := hq
  simp only [input] at hc hsent hp
  have ho := foldl_toJob (fun l p => match p with | .ToSession x => l ++ [x] | .ToJob _ => l) (fun _ _ => rfl) js st.own
  simp only [stepOnWith, hsent, hc, hp, List.nil_append, Quint.List.foldl, List.foldl]
  refine ⟨?_, by simp⟩
  cases st; simp only [SessionState.mk.injEq, true_and, and_true]
  exact ⟨by simp, ho⟩

/-- A step of `host_session.qnt`'s that sends the host nothing and posts only to the job. -/
structure Silent (st r : SS) : Prop where
  sent : r.sent = st.sent
  posts : ∃ js : List JMsg, r.posts = st.posts ++ js.map Msg.ToJob


/-- A silent step, read from outside: the session part replaced, the channel as the step left it, and
the end of the stream sent if the step closed it. -/
theorem stepOnWith_silent (st : SessionState) (s : Session) (r : SS) (hq : Silent (input st s) r) :
    (stepOnWith st r).s = { st with s := r.s, chanClosed := r.chanClosed,
                                    endSent := st.endSent || (r.chanClosed && !st.chanClosed) } ∧
      (stepOnWith st r).out.toHost =
        if (r.chanClosed && !st.chanClosed) = true then [ToHostFrame.ToHostEnd] else [] := by
  obtain ⟨hsent, js, hp⟩ := hq
  simp only [input] at hsent hp
  have ho := foldl_toJob (fun l p => match p with | .ToSession x => l ++ [x] | .ToJob _ => l) (fun _ _ => rfl) js st.own
  simp only [stepOnWith, hsent, hp, List.nil_append, Quint.List.foldl, List.foldl]
  refine ⟨?_, by simp⟩
  cases st; simp only [SessionState.mk.injEq, true_and, and_true]
  exact ho

theorem silent_close (st : SS) : Silent st («host_session::close» st) := by
  rw [close_eq]; split <;> exact ⟨rfl, ⟨[], by simp⟩⟩

theorem silent_reportLost (st : SS) : Silent st («host_session::reportLost» st) := by
  unfold «host_session::reportLost»; split
  · exact ⟨rfl, ⟨[], by simp⟩⟩
  · exact ⟨rfl, ⟨[.JHostLost], by simp [«host_session::post»]⟩⟩

theorem Silent.trans {a b c : SS} (h₁ : Silent a b) (h₂ : Silent b c) : Silent a c := by
  obtain ⟨j₁, hj₁⟩ := h₁.posts
  obtain ⟨j₂, hj₂⟩ := h₂.posts
  exact ⟨h₂.sent.trans h₁.sent, ⟨j₁ ++ j₂, by simp [hj₂, hj₁]⟩⟩

/-- Ending the host: how it ends recorded, its loss told, the channel closed; nothing sent. -/
theorem silent_end (st : SS) (e : Ending) : Silent st («host_session::end» st e) := by
  rw [end_nf]; refine ⟨rfl, ?_⟩
  by_cases hc : st.s.lostReported = false ∧ (if st.s.ending = .NoEnding then e else st.s.ending) = .Lost
  · exact ⟨[.JHostLost], by rw [ite_eq_left hc]; rfl⟩
  · exact ⟨[], by rw [ite_eq_right hc]; simp⟩

/-- What ending the host does to the session: closed (and the channel with it), the rest of the
skeleton as it was. -/
theorem end_s (st : SS) (e : Ending) :
    Skel { («host_session::end» st e).s with closed := st.s.closed } st.s ∧
      («host_session::end» st e).s.closed = true ∧
      («host_session::end» st e).chanClosed = (st.chanClosed || !st.s.closed) := by
  rw [end_nf]; exact ⟨⟨fun _ => .rfl, fun _ => rfl, fun _ => rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩, rfl, rfl⟩

/-! Leasing a VM: `sLease` creates the VM numbered `nextId` for the lease, ended at once if the session is
closing, then asks the host for it as any request. -/

/-- Session `a` is `b` with VM `b.nextId` made anew, the next id past it; the rest of the skeleton as it
was. -/
structure NewVm (a b : Session) (r : Int) : Prop where
  keys : ∀ k, k ∈ a.vms ↔ k ∈ b.vms ∨ k = b.nextId
  disposing : ∀ k, k ≠ b.nextId → (Quint.Map.get a.vms k).disposing = (Quint.Map.get b.vms k).disposing
  ref : ∀ k, k ≠ b.nextId → (Quint.Map.get a.vms k).ref = (Quint.Map.get b.vms k).ref
  nextId : a.nextId = b.nextId + 1
  pending : a.pending = b.pending
  rejected : a.rejected = b.rejected
  closed : a.closed = b.closed
  peerClosed : a.peerClosed = b.peerClosed
  ended : a.ended = b.ended
  ids : a.ids = Quint.Map.put b.ids r b.nextId

theorem NewVm.skel {a b c : Session} {r : Int} (h₁ : Skel a b) (h₂ : NewVm b c r) : NewVm a c r where
  keys k := (h₁.keys k).trans (h₂.keys k)
  disposing k hk := (h₁.disposing k).trans (h₂.disposing k hk)
  ref k hk := (h₁.ref k).trans (h₂.ref k hk)
  nextId := h₁.nextId.trans h₂.nextId
  pending := h₁.pending.trans h₂.pending
  rejected := h₁.rejected.trans h₂.rejected
  closed := h₁.closed.trans h₂.closed
  peerClosed := h₁.peerClosed.trans h₂.peerClosed
  ended := h₁.ended.trans h₂.ended
  ids := h₁.ids.trans h₂.ids

/-- What `sLease` does before it asks the host. -/
def leasePre (x : SS) (r : Int) : SS :=
  let st1 := «host_session::updVm»
    { x with s := { x.s with ids := Quint.Map.put x.s.ids r x.s.nextId, nextId := x.s.nextId + 1 } } x.s.nextId
    (fun _ => { «host_session::noVm» with ref := r })
  if st1.s.peerClosed then «host_session::markExited» st1 x.s.nextId («host_session::closedExit» st1.s) true
  else st1

/-- `withNext` adds the record of VM `nextId`, if there is none, and changes nothing else. -/
theorem withNext_eq (s : Session) :
    ∃ m, «session_component::withNext» s = { s with vms := m } ∧ (∀ k, k ∈ m ↔ k ∈ s.vms ∨ k = s.nextId) ∧
      ∀ k, k ≠ s.nextId → Quint.Map.get m k = Quint.Map.get s.vms k := by
  unfold «session_component::withNext»
  split
  · rename_i h
    have hn : s.nextId ∈ s.vms := by simpa using h
    exact ⟨s.vms, rfl, fun _ => ⟨.inl, fun h => h.elim id (fun e => e ▸ hn)⟩, fun _ _ => rfl⟩
  · exact ⟨_, rfl, fun k => by rw [Quint.Map.mem_put]; exact Or.comm,
      fun k hk => Quint.Map.get_put_of_ne _ (Ne.symm hk)⟩

/-- Before it asks the host, `sLease` has made VM `nextId`, and posted to the job at most. -/
theorem leasePre_spec (s : Session) (c : Bool) (r : Int) :
    NewVm (leasePre (input' («session_component::withNext» s) c) r).s s r ∧
      (leasePre (input' («session_component::withNext» s) c) r).chanClosed = c ∧
      (leasePre (input' («session_component::withNext» s) c) r).sent = [] ∧
      (Quint.Map.get (leasePre (input' («session_component::withNext» s) c) r).s.vms s.nextId).ref = r ∧
      ∃ js : List JMsg, (leasePre (input' («session_component::withNext» s) c) r).posts = js.map Msg.ToJob := by
  obtain ⟨m, hw, hk, hg⟩ := withNext_eq s
  rw [hw]
  let st1 := «host_session::updVm»
    { input' { s with vms := m } c with s := { s with vms := m, ids := Quint.Map.put s.ids r s.nextId, nextId := s.nextId + 1 } }
    s.nextId (fun _ => { «host_session::noVm» with ref := r })
  have h1 : NewVm st1.s s r := {
    keys := fun k => by
      simp only [st1, «host_session::updVm», Quint.Map.mem_setBy, hk]
      exact ⟨fun h => h.elim .inr id, .inr⟩
    disposing := fun k hk' => by
      simp only [st1, «host_session::updVm»]
      rw [Quint.Map.get_setBy_of_ne _ (Ne.symm hk'), hg k hk']
    ref := fun k hk' => by
      simp only [st1, «host_session::updVm»]
      rw [Quint.Map.get_setBy_of_ne _ (Ne.symm hk'), hg k hk']
    nextId := rfl, pending := rfl, rejected := rfl, closed := rfl, peerClosed := rfl, ended := rfl, ids := rfl }
  have hq : Quiet st1 (leasePre (input' { s with vms := m } c) r) := by
    unfold leasePre
    dsimp only
    split
    · exact quiet_markExited _ _ _ _
    · exact Quiet.rfl' _
  have h1r : (Quint.Map.get st1.s.vms s.nextId).ref = r := by
    simp only [st1, «host_session::updVm», Quint.Map.get_setBy_self]
  obtain ⟨hs, hc, hsent, js, hp⟩ := hq
  exact ⟨NewVm.skel hs h1, hc, hsent, (hs.ref _).trans h1r, js, hp.trans (List.nil_append _)⟩

/-! Answers from the host: a request answered waits no more, and a VM's lease or exit may change. -/

/-- The VM a request is about. -/
def reqId (req : Req) : Int := match req with | .LeaseReq i | .DisposeReq i => i

/-- Whether a request about VM `k` waits for its reply. -/
def Waits (s : Session) (k : Int) : Prop := ∃ req ∈ s.pending, reqId req = k

/-- Session `a` is `b` with some of the requests waiting answered: a VM's record may appear, if a request
about it waited. -/
structure Sub (a b : Session) : Prop where
  keysOld : ∀ k ∈ b.vms, k ∈ a.vms
  keysNew : ∀ k ∈ a.vms, k ∈ b.vms ∨ Waits b k
  disposing : ∀ k, (Quint.Map.get a.vms k).disposing = (Quint.Map.get b.vms k).disposing
  ref : ∀ k, (Quint.Map.get a.vms k).ref = (Quint.Map.get b.vms k).ref
  nextId : a.nextId = b.nextId
  pending : ∀ x ∈ a.pending, x ∈ b.pending
  rejected : a.rejected = b.rejected
  closed : a.closed = b.closed
  peerClosed : a.peerClosed = b.peerClosed
  ids : a.ids = b.ids

theorem Skel.sub {a b : Session} (h : Skel a b) : Sub a b :=
  ⟨fun k hk => (h.keys k).mpr hk, fun k hk => .inl ((h.keys k).mp hk), h.disposing, h.ref, h.nextId,
    fun _ hx => h.pending ▸ hx, h.rejected, h.closed, h.peerClosed, h.ids⟩

theorem Sub.trans {a b c : Session} (h₁ : Sub a b) (h₂ : Sub b c) : Sub a c :=
  ⟨fun k hk => h₁.keysOld k (h₂.keysOld k hk),
    fun k hk => (h₁.keysNew k hk).elim (fun hb => h₂.keysNew k hb)
      (fun ⟨r, hr, he⟩ => .inr ⟨r, h₂.pending r hr, he⟩),
    fun k => (h₁.disposing k).trans (h₂.disposing k), fun k => (h₁.ref k).trans (h₂.ref k),
    h₁.nextId.trans h₂.nextId, fun x hx => h₂.pending x (h₁.pending x hx), h₁.rejected.trans h₂.rejected, h₁.closed.trans h₂.closed,
    h₁.peerClosed.trans h₂.peerClosed, h₁.ids.trans h₂.ids⟩

/-- A step that answers requests: as quiet, but for the requests waiting. -/
structure Answer (st r : SS) : Prop where
  sub : Sub r.s st.s
  chan : r.chanClosed = st.chanClosed
  sent : r.sent = st.sent
  posts : ∃ js : List JMsg, r.posts = st.posts ++ js.map Msg.ToJob

theorem Quiet.answer {st r : SS} (h : Quiet st r) : Answer st r := ⟨h.skel.sub, h.chan, h.sent, h.posts⟩

theorem Answer.trans {a b c : SS} (h₁ : Answer a b) (h₂ : Answer b c) : Answer a c := by
  obtain ⟨j₁, hj₁⟩ := h₁.posts
  obtain ⟨j₂, hj₂⟩ := h₂.posts
  exact ⟨h₂.sub.trans h₁.sub, h₂.chan.trans h₁.chan, h₂.sent.trans h₁.sent, ⟨j₁ ++ j₂, by simp [hj₂, hj₁]⟩⟩

theorem answered_answer (st : SS) (req : Req) : Answer st («host_session::answered» st req).1 := by
  unfold «host_session::answered»
  refine ⟨⟨fun _ h => h, fun _ h => .inl h, fun _ => rfl, fun _ => rfl, rfl, ?_, rfl, rfl, rfl, rfl⟩, rfl, rfl,
    ⟨[], by simp⟩⟩
  intro x hx
  exact (List.mem_filter.mp hx).1

/-- Updating the record of a VM it has, or that a request waited for. -/
theorem answer_updVm {x y : SS} (hy : Answer x y) (id : Int) (f : SVm → SVm)
    (hf : ∀ v, (f v).disposing = v.disposing) (hr : ∀ v, (f v).ref = v.ref) (hw : id ∈ x.s.vms ∨ Waits x.s id) :
    Answer x («host_session::updVm» y id f) where
  sub := {
    keysOld := fun k hk => (Quint.Map.mem_setBy _ _ _ _).mpr (.inr (hy.sub.keysOld k hk))
    keysNew := fun k hk => by
      rcases (Quint.Map.mem_setBy _ _ _ _).mp hk with rfl | hk
      · exact hw
      · exact hy.sub.keysNew k hk
    disposing := fun k => (disposing_setBy _ _ _ _ hf).trans (hy.sub.disposing k)
    ref := fun k => (ref_setBy _ _ _ _ hr).trans (hy.sub.ref k)
    nextId := hy.sub.nextId
    pending := hy.sub.pending
    rejected := hy.sub.rejected
    closed := hy.sub.closed
    peerClosed := hy.sub.peerClosed
    ids := hy.sub.ids }
  chan := hy.chan
  sent := hy.sent
  posts := hy.posts

/-- A request found answered was waiting. -/
theorem answered_found (st : SS) (req : Req) (h : («host_session::answered» st req).2 = true) :
    req ∈ st.s.pending := by
  unfold «host_session::answered» at h
  simp only [Quint.List.select, Quint.List.length_eq, gt_iff_lt, decide_eq_true_eq] at h
  generalize hl : List.filter (fun x => decide (x = req)) st.s.pending = l at h
  obtain ⟨x, hx⟩ := List.exists_mem_of_length_pos (by omega : 0 < l.length)
  rw [← hl] at hx
  have := List.mem_filter.mp hx
  exact (of_decide_eq_true this.2) ▸ this.1

/-- A message from the host answers requests, or is a breach of the protocol, after the VM it names
ended, maybe. -/
theorem sReceived_cases (x : SS) (h : H2C) :
    Answer x («host_session::sReceived» x h) ∨
      ∃ y, Quiet x y ∧ «host_session::sReceived» x h = «host_session::breach» y := by
  unfold «host_session::sReceived»
  split
  · exact .inl (Quiet.rfl' _).answer
  have ha := fun req => answered_answer x req
  -- A lease answered was asked: its VM's record is updated, and the job told.
  have hw := fun (id : Int) (hf : («host_session::answered» x (.LeaseReq id)).2 = true) =>
    (Or.inr ⟨_, answered_found x _ hf, rfl⟩ : id ∈ x.s.vms ∨ Waits x.s id)
  have hpost := fun (y : SS) (j : JMsg) => Quiet.answer (⟨Skel.rfl' _, rfl, rfl, ⟨[j], rfl⟩⟩ :
    Quiet y («host_session::post» y (.ToJob j)))
  cases h with
  | LeaseOk id =>
    left; dsimp only; split
    · rename_i hc
      apply Answer.trans _ (hpost _ _)
      exact answer_updVm (ha _) id _ (fun _ => rfl) (fun _ => rfl) (hw id ((Bool.and_eq_true _ _).mp hc).1)
    · exact ha _
  | LeaseErr id =>
    left; dsimp only; split
    · rename_i hc
      unfold «host_session::refuseLease»
      apply Answer.trans _ (hpost _ _)
      exact answer_updVm (ha _) id _ (fun _ => rfl) (fun _ => rfl) (hw id ((Bool.and_eq_true _ _).mp hc).1)
    · exact ha _
  | DisposeOk id =>
    left; dsimp only; split
    · exact (ha _).trans (quiet_markExited _ _ _ _).answer
    · exact ha _
  | DisposeErr id =>
    left; dsimp only; split
    · exact (ha _).trans (quiet_markExited _ _ _ _).answer
    · exact ha _
  | Exited e =>
    dsimp only; split
    · exact .inl (quiet_markExited _ _ _ _).answer
    · exact .inr ⟨x, Quiet.rfl' _, rfl⟩
  | ExitedInvalid id =>
    refine .inr ⟨_, ?_, rfl⟩
    split
    · exact quiet_markExited _ _ _ _
    · exact Quiet.rfl' _
  | Garbage => exact .inl (Quiet.rfl' _).answer
  | Request => exact .inr ⟨x, Quiet.rfl' _, rfl⟩
  | Oversized => exact .inl (Quiet.rfl' _).answer

/-! Breaching the protocol, and what a step that sends nothing does. -/

/-- `stopPeer`: every request waiting fails, `settle` posted with the first; of a session whose requests
already fail at once, none waits. -/
theorem stopPeer_spec (z : SS) (hpe : z.s.peerClosed = true → z.s.pending = []) :
    («host_session::stopPeer» z).s =
        { z.s with peerClosed := true, pending := [], rejected := z.s.rejected ++ z.s.pending } ∧
      («host_session::stopPeer» z).posts =
        z.posts ++ (if z.s.rejected = [] ∧ z.s.pending ≠ [] then [Msg.ToSession .SSettle] else []) ∧
      («host_session::stopPeer» z).chanClosed = z.chanClosed ∧ («host_session::stopPeer» z).sent = z.sent := by
  rw [stopPeer_nf]
  by_cases hpc : z.s.peerClosed = true <;> simp_all

/-- A breach, of a session not closing: it ends, lost, the channel closes, and every request waiting
fails. -/
theorem breach_spec (y : SS) (hcl : y.s.closed = false) (hpc : y.s.peerClosed = false) :
    ∃ js : List JMsg,
      Skel { («host_session::breach» y).s with closed := y.s.closed, peerClosed := y.s.peerClosed,
                                                pending := y.s.pending, rejected := y.s.rejected } y.s ∧
      («host_session::breach» y).s.closed = true ∧ («host_session::breach» y).s.peerClosed = true ∧
      («host_session::breach» y).s.pending = [] ∧
      («host_session::breach» y).s.rejected = y.s.rejected ++ y.s.pending ∧
      («host_session::breach» y).chanClosed = true ∧ («host_session::breach» y).sent = y.sent ∧
      («host_session::breach» y).posts = y.posts ++ js.map Msg.ToJob ++
        (if y.s.rejected = [] ∧ y.s.pending ≠ [] then [Msg.ToSession .SSettle] else []) := by
  unfold «host_session::breach»
  rw [stopPeer_nf, end_nf]
  by_cases hl : y.s.lostReported = false ∧ (if y.s.ending = .NoEnding then Ending.Lost else y.s.ending) = .Lost <;>
    [refine ⟨[.JHostLost], ?_⟩; refine ⟨[], ?_⟩] <;>
    exact ⟨⟨fun _ => .rfl, fun _ => rfl, fun _ => rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩, rfl, by
      (first | rw [ite_eq_left hl] | rw [ite_eq_right hl]); simp [hcl, hpc]⟩

/-- A step that answers requests, read from outside: its session, and nothing sent. -/
theorem stepOnWith_answer (st : SessionState) (s : Session) (r : SS) (hq : Answer (input st s) r) :
    (stepOnWith st r).s = { st with s := r.s } ∧ (stepOnWith st r).out.toHost = [] := by
  obtain ⟨_, hc, hsent, js, hp⟩ := hq
  simp only [input] at hc hsent hp
  have ho := foldl_toJob (fun l p => match p with | .ToSession x => l ++ [x] | .ToJob _ => l) (fun _ _ => rfl) js st.own
  simp only [stepOnWith, hsent, hc, hp, List.nil_append, Quint.List.foldl, List.foldl]
  refine ⟨?_, by simp⟩
  cases st; simp only [SessionState.mk.injEq, true_and, and_true]
  exact ⟨by simp, ho⟩

/-- A step that sends the host nothing, read from outside. -/
theorem stepOnWith_unsent (st : SessionState) (r : SS) (hs : r.sent = []) :
    (stepOnWith st r).s = { st with s := r.s, chanClosed := r.chanClosed, own := (stepOnWith st r).s.own,
                                    endSent := st.endSent || (r.chanClosed && !st.chanClosed) } ∧
      (stepOnWith st r).out.toHost = if (r.chanClosed && !st.chanClosed) = true then [ToHostFrame.ToHostEnd] else [] := by
  simp only [stepOnWith, hs, Quint.List.foldl, List.foldl]
  exact ⟨trivial, by simp⟩

theorem foldl_snoc {α : Type} (o : List α) : ∀ acc : List α, List.foldl (fun l x => l ++ [x]) acc o = acc ++ o := by
  induction o with
  | nil => intro acc; simp
  | cons x o ih => intro acc; simp only [List.foldl]; rw [ih]; simp

/-- What a step posts to itself joins the session's own queue. -/
theorem stepOnWith_own (st : SessionState) (r : SS) (js : List JMsg) (o : List SMsg)
    (h : r.posts = js.map Msg.ToJob ++ o.map Msg.ToSession) : (stepOnWith st r).s.own = st.own ++ o := by
  simp only [stepOnWith, Quint.List.foldl, h, List.foldl_append, List.foldl_map, List.foldl_ignore]
  exact foldl_snoc o st.own

/-! Its own steps: `settle`, and the channel's close handlers. -/

theorem quiet_post (y : SS) (j : JMsg) : Quiet y («host_session::post» y (.ToJob j)) :=
  ⟨Skel.rfl' _, rfl, rfl, ⟨[j], rfl⟩⟩

theorem foldl_induction {α β : Type} {P : β → Prop} {l : List α} {init : β} {f : β → α → β} (h0 : P init)
    (hf : ∀ acc, ∀ x ∈ l, P acc → P (f acc x)) : P (Quint.List.foldl l init f) := by
  unfold Quint.List.foldl
  induction l generalizing init with
  | nil => exact h0
  | cons x l ih =>
    exact ih (hf init x List.mem_cons_self h0) (fun acc y hy => hf acc y (List.mem_cons_of_mem x hy))

/-- Session `a` is `b` with the records of VMs that requests `l` are about updated, and made if missing. -/
structure Grows (a b : Session) (l : List Req) : Prop where
  keysOld : ∀ k ∈ b.vms, k ∈ a.vms
  keysNew : ∀ k ∈ a.vms, k ∈ b.vms ∨ ∃ req ∈ l, reqId req = k
  disposing : ∀ k, (Quint.Map.get a.vms k).disposing = (Quint.Map.get b.vms k).disposing
  ref : ∀ k, (Quint.Map.get a.vms k).ref = (Quint.Map.get b.vms k).ref
  nextId : a.nextId = b.nextId
  pending : a.pending = b.pending
  rejected : a.rejected = b.rejected
  closed : a.closed = b.closed
  peerClosed : a.peerClosed = b.peerClosed
  ids : a.ids = b.ids

/-- A step that only updates the records of the VMs that requests `l` are about, and tells the job. -/
structure Tame (st r : SS) (l : List Req) : Prop where
  grows : Grows r.s st.s l
  chan : r.chanClosed = st.chanClosed
  sent : r.sent = st.sent
  posts : ∃ js : List JMsg, r.posts = st.posts ++ js.map Msg.ToJob

theorem Quiet.tame {st r : SS} (h : Quiet st r) (l : List Req) : Tame st r l :=
  ⟨⟨fun k hk => (h.skel.keys k).mpr hk, fun k hk => .inl ((h.skel.keys k).mp hk), h.skel.disposing,
    h.skel.ref, h.skel.nextId, h.skel.pending, h.skel.rejected, h.skel.closed, h.skel.peerClosed, h.skel.ids⟩, h.chan,
    h.sent, h.posts⟩

theorem Tame.trans {a b c : SS} {l : List Req} (h₁ : Tame a b l) (h₂ : Tame b c l) : Tame a c l := by
  obtain ⟨j₁, hj₁⟩ := h₁.posts
  obtain ⟨j₂, hj₂⟩ := h₂.posts
  refine ⟨⟨fun k hk => h₂.grows.keysOld k (h₁.grows.keysOld k hk), fun k hk => ?_,
    fun k => (h₂.grows.disposing k).trans (h₁.grows.disposing k), fun k => (h₂.grows.ref k).trans (h₁.grows.ref k),
    h₂.grows.nextId.trans h₁.grows.nextId,
    h₂.grows.pending.trans h₁.grows.pending, h₂.grows.rejected.trans h₁.grows.rejected, h₂.grows.closed.trans h₁.grows.closed,
    h₂.grows.peerClosed.trans h₁.grows.peerClosed, h₂.grows.ids.trans h₁.grows.ids⟩, h₂.chan.trans h₁.chan,
    h₂.sent.trans h₁.sent,
    ⟨j₁ ++ j₂, by simp [hj₂, hj₁]⟩⟩
  rcases h₂.grows.keysNew k hk with hb | hl
  · exact h₁.grows.keysNew k hb
  · exact .inr hl

/-- Telling the job, maybe. -/
theorem tame_ite_post {a y : SS} {l : List Req} {c : Prop} [Decidable c] {j : JMsg} (h : Tame a y l) :
    Tame a (if c then «host_session::post» y (.ToJob j) else y) l := by
  split
  · exact h.trans ((quiet_post _ _).tame _)
  · exact h

/-- `settle`: the handlers of the failed requests run, each failing a lease or ending a VM, and are told
to the job; none is left. -/
theorem tame_sSettle (x : SS) :
    Tame { x with s := { x.s with rejected := [] } } («host_session::sSettle» x) x.s.rejected := by
  unfold «host_session::sSettle»
  dsimp only
  -- Told to the job, if any; before, the fold over the failed requests.
  apply tame_ite_post
  apply foldl_induction (P := fun acc : Rec_rejections_st =>
    Tame { x with s := { x.s with rejected := [] } } acc.st x.s.rejected) ((Quiet.rfl' _).tame _)
  intro acc req hreq hq
  cases req with
  | LeaseReq id =>
    dsimp only; split
    · refine hq.trans ⟨⟨fun k hk => (Quint.Map.mem_setBy _ _ _ _).mpr (.inr hk), fun k hk => ?_,
        fun k => disposing_setBy _ _ _ _ (fun _ => rfl), fun k => ref_setBy _ _ _ _ (fun _ => rfl), rfl, rfl, rfl,
        rfl, rfl, rfl⟩, rfl, rfl, ⟨[], (List.append_nil _).symm⟩⟩
      rcases (Quint.Map.mem_setBy _ _ _ _).mp hk with rfl | hk
      · exact .inr ⟨_, hreq, rfl⟩
      · exact .inl hk
    · exact hq
  | DisposeReq id =>
    dsimp only; split
    · exact hq.trans ((quiet_markExited _ _ _ _).tame _)
    · exact hq

/-- The channel's close handlers, once: the session ends and closes, then ends each VM it has. -/
theorem sEnded_eq (x : SS) (hne : x.s.ended = false) :
    ∃ y0 : SS,
      «host_session::sEnded» x = «host_session::stopPeer» («host_session::reportLost»
        (Quint.Set.fold («host_session::vmIds» y0.s) y0
          (fun y id => «host_session::markExited» y id («host_session::closedExit» y0.s) true))) ∧
      Skel { y0.s with closed := x.s.closed, ended := x.s.ended } x.s ∧ y0.s.closed = true ∧
      y0.chanClosed = true ∧ y0.sent = x.sent ∧ y0.posts = x.posts ∧ y0.s.vms = x.s.vms ∧
      y0.s.ending = (if decide (x.s.ending = .NoEnding) = true then .Lost else x.s.ending) ∧
      y0.s.lostReported = x.s.lostReported := by
  unfold «host_session::sEnded»
  rw [ite_eq_right (by rw [hne]; exact Bool.false_ne_true)]
  exact ⟨_, rfl, ⟨fun _ => .rfl, fun _ => rfl, fun _ => rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩, rfl, rfl, rfl, rfl, rfl, rfl,
    rfl⟩

/-- Ending each VM, reporting the host lost, and failing every request waiting: the VMs and the channel as
they were, `settle` posted to itself at most. -/
theorem shut_spec (y0 : SS) (S : Quint.Set Int) (r : Reason) :
    ∃ (js : List JMsg) (o : List SMsg), (∀ m ∈ o, m = .SSettle) ∧
      Skel { («host_session::stopPeer» («host_session::reportLost» (Quint.Set.fold S y0
              (fun y id => «host_session::markExited» y id r true)))).s with
            peerClosed := y0.s.peerClosed, pending := y0.s.pending, rejected := y0.s.rejected } y0.s ∧
      («host_session::stopPeer» («host_session::reportLost» (Quint.Set.fold S y0
          (fun y id => «host_session::markExited» y id r true)))).chanClosed = y0.chanClosed ∧
      («host_session::stopPeer» («host_session::reportLost» (Quint.Set.fold S y0
          (fun y id => «host_session::markExited» y id r true)))).sent = y0.sent ∧
      («host_session::stopPeer» («host_session::reportLost» (Quint.Set.fold S y0
          (fun y id => «host_session::markExited» y id r true)))).posts =
        y0.posts ++ js.map Msg.ToJob ++ o.map Msg.ToSession := by
  have hq : Quiet y0 (Quint.Set.fold S y0 (fun y id => «host_session::markExited» y id r true)) :=
    Quint.Set.fold_induction (P := fun y => Quiet y0 y) (Quiet.rfl' _)
      (fun acc id _ h => h.trans (quiet_markExited acc id r true))
  generalize Quint.Set.fold S y0 (fun y id => «host_session::markExited» y id r true) = y2 at hq ⊢
  have hsk : Skel («host_session::reportLost» y2).s y0.s := (skel_reportLost y2).trans hq.skel
  have hrl : («host_session::reportLost» y2).chanClosed = y2.chanClosed := by
    unfold «host_session::reportLost»; split <;> rfl
  obtain ⟨hrs, js1, hrp⟩ := silent_reportLost y2
  obtain ⟨js0, hq0⟩ := hq.posts
  have hskel : Skel
      { («host_session::reportLost» y2).s with peerClosed := y0.s.peerClosed, pending := y0.s.pending,
                                               rejected := y0.s.rejected } y0.s :=
    ⟨hsk.keys, hsk.disposing, hsk.ref, hsk.nextId, rfl, rfl, hsk.closed, rfl, hsk.ended, hsk.ids⟩
  rw [stopPeer_eq]
  split
  · refine ⟨js0 ++ js1, [], fun _ h => absurd h List.not_mem_nil, hskel, hrl.trans hq.chan, hrs.trans hq.sent, ?_⟩
    rw [hrp, hq0]; simp
  · refine ⟨js0 ++ js1, if («host_session::reportLost» y2).s.rejected = [] ∧ («host_session::reportLost» y2).s.pending ≠ []
      then [.SSettle] else [], fun m hm => ?_, hskel, hrl.trans hq.chan, hrs.trans hq.sent, ?_⟩
    · split at hm
      · exact List.mem_singleton.mp hm
      · exact absurd hm List.not_mem_nil
    · show (if _ then _ else _) = _
      rw [hrp, hq0]
      split <;> simp

/-- A step that updates records and tells the job, read from outside: its session, and nothing sent. -/
theorem stepOnWith_tame (st : SessionState) (s : Session) (r : SS) (l : List Req) (hq : Tame (input st s) r l) :
    (stepOnWith st r).s = { st with s := r.s } ∧ (stepOnWith st r).out.toHost = [] := by
  obtain ⟨_, hc, hsent, js, hp⟩ := hq
  simp only [input] at hc hsent hp
  have ho := foldl_toJob (fun l p => match p with | .ToSession x => l ++ [x] | .ToJob _ => l) (fun _ _ => rfl) js st.own
  simp only [stepOnWith, hsent, hc, hp, List.nil_append, Quint.List.foldl, List.foldl]
  refine ⟨?_, by simp⟩
  cases st; simp only [SessionState.mk.injEq, true_and, and_true]
  exact ⟨by simp, ho⟩
