/-! `HostSession` refines its contract on the channel in the `by_vm` abstraction: the proofs of what it
reads, and of its own steps, written out. The view of VM `v` sees what the session asked the host
(`leased`, `disposed`, whether it ended its stream), and the invariant reads the session's skeleton
(`Skel`), what it posted to itself, and the leases the job asked; most of what the session does (a VM's
lease and exit, how it ends, what it tells the job) is outside both. -/

local notation "invS" => «by_vm::inv_HostSession»
local notation "fS" => «by_vm::f_HostSession»

-- Read through the lemmas below, not unfolded; the job's requests through what they leave of the leases
-- asked.
attribute [-simp] «by_vm::inv_HostSession» «by_vm::f_HostSession» «job_requests::receive_jobIn»

theorem keys_eq' {r r' : Std.ExtTreeMap Int SVm compare} (hk : ∀ x, x ∈ r' ↔ x ∈ r) :
    Quint.Map.keys r' = Quint.Map.keys r :=
  Std.ExtTreeSet.ext_mem (fun k => by simp [hk])

/-- The invariant reads the skeleton, the channel's flag, the session's posts to itself, what it asked
the host, and the leases the job asked. -/
theorem invS_congr {st st' : SessionState} {job job' : JobRequestsState} (pool : ByVmPoolEventsState)
    (process : HostShared) (wire : ByVmHostFramesState) (v : Int) (hs : Skel st'.s st.s)
    (hc : st'.chanClosed = st.chanClosed) (ho : st'.own = st.own) (hl : st'.leased = st.leased)
    (hd : st'.disposed = st.disposed) (hll : st'.lastLeased = st.lastLeased) (he : st'.endSent = st.endSent)
    (ha : job'.asked = job.asked) :
    invS st' job' pool process wire v = invS st job pool process wire v := by
  unfold «by_vm::inv_HostSession» «by_vm::reqOk»
  simp only [hc, ho, hl, hd, hll, he, ha, hs.nextId, hs.pending, hs.rejected, hs.closed, hs.peerClosed,
    hs.ended, keys_eq' hs.keys, hs.ref, hs.disposing]

theorem fS_congr {st st' : SessionState} (v : Int) (hl : st'.leased = st.leased)
    (hd : st'.disposed = st.disposed) (he : st'.endSent = st.endSent) : fS st' v = fS st v := by
  unfold «by_vm::f_HostSession»; rw [hl, hd, he]

/-! ## The invariant, fact by fact -/

/-- `inv_HostSession` at view `v`, as named facts. -/
structure InvP (st : SessionState) (job : JobRequestsState) (v : Int) : Prop where
  -- What it sent.
  lastLo : -1 ≤ st.lastLeased
  lastHi : st.lastLeased < st.s.nextId
  lastMem : st.lastLeased = -1 ∨ st.lastLeased ∈ st.leased
  leasedV : v ∈ st.leased → 0 ≤ v ∧ v ≤ st.lastLeased
  disposedV : v ∈ st.disposed → v ∈ st.leased
  -- Its VMs.
  nextIdNonneg : 0 ≤ st.s.nextId
  has : v ∈ st.s.vms ↔ 0 ≤ v ∧ v < st.s.nextId
  keys : ∀ w ∈ st.s.vms, 0 ≤ w ∧ w < st.s.nextId
  leasedRange : ∀ w ∈ st.leased, 0 ≤ w ∧ w ≤ st.lastLeased
  disposedLeased : ∀ w ∈ st.disposed, w ∈ st.leased
  refAsked : v ∈ st.s.vms → (Quint.Map.get st.s.vms v).ref ∈ job.asked
  refUnique : v ∈ st.s.vms → ∀ w ∈ st.s.vms, w ≠ v →
    (Quint.Map.get st.s.vms w).ref ≠ (Quint.Map.get st.s.vms v).ref
  askedHas : ∀ r ∈ job.asked, ∃ w ∈ st.s.vms, (Quint.Map.get st.s.vms w).ref = r
  disposing : v ∈ st.disposed → (Quint.Map.get st.s.vms v).disposing = true
  unleased : v ∈ st.s.vms → v ∉ st.leased → st.chanClosed = true
  -- The channel.
  closed : st.s.closed = true → st.chanClosed = true
  peerClosed : st.s.peerClosed = true → st.chanClosed = true
  endSent : st.endSent = true → st.chanClosed = true
  ended : st.s.ended = true → st.s.closed = true
  pendingEmpty : st.s.peerClosed = true → st.s.pending = []
  -- What waits.
  pendingOk : ∀ req ∈ st.s.pending, reqId req ∈ st.s.vms
  rejectedOk : ∀ req ∈ st.s.rejected, reqId req ∈ st.s.vms
  own : (st.own = [] ∧ st.s.rejected = []) ∨ (st.own = [.SSettle] ∧ st.s.rejected ≠ [])

/-- A fold with `&&` from `true` is `all`. -/
theorem foldl_and {α : Type} (p : α → Bool) (l : List α) : ∀ b,
    Quint.List.foldl l b (fun b x => b && p x) = (b && l.all p) := by
  induction l with
  | nil => intro b; simp [Quint.List.foldl]
  | cons y l ih => intro b; simp only [Quint.List.foldl, List.foldl] at ih ⊢; rw [ih]; simp [Bool.and_assoc]

theorem reqOk_eq (s : Session) (req : Req) :
    «by_vm::reqOk» s req = Quint.Set.mem (reqId req) (Quint.Map.keys s.vms) := by
  cases req <;> rfl

theorem invS_iff (st : SessionState) (job : JobRequestsState) (pool : ByVmPoolEventsState)
    (process : HostShared) (wire : ByVmHostFramesState) (v : Int) :
    invS st job pool process wire v = true ↔ InvP st job v := by
  unfold «by_vm::inv_HostSession»
  simp only [reqOk_eq, foldl_and, Bool.and_eq_true, Bool.true_and, List.all_eq_true, decide_eq_true_eq,
    Bool.or_eq_true, Bool.not_eq_true', beq_iff_eq, Quint.Set.mem_eq_decide, Quint.Map.mem_keys,
    Quint.Set.forall_eq_true, Quint.Set.exists_eq_true, Quint.Set.subseteq_eq_true, decide_eq_false_iff_not]
  constructor
  · rintro ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩, h6⟩, h7⟩, h8⟩, h9⟩, h10⟩, h11⟩, h12⟩, h13⟩, h14⟩, h15⟩, h16⟩, h17⟩, h18⟩, h19⟩, h20⟩, h21⟩, h22⟩, h23⟩
    exact {
      lastLo := h1, lastHi := h2, lastMem := h3,
      leasedV := fun hv => h4.resolve_left (not_not_intro hv),
      disposedV := fun hv => h5.resolve_left (not_not_intro hv),
      nextIdNonneg := h6,
      has := decide_eq_decide.mp (h7.trans (Bool.decide_and _ _).symm),
      keys := h8, leasedRange := h9, disposedLeased := h10,
      refAsked := fun hv => h11.resolve_left (not_not_intro hv),
      refUnique := fun hv w hw hne => ((h12.resolve_left (not_not_intro hv)) w hw).resolve_left (not_not_intro hne),
      askedHas := h13,
      disposing := fun hv => h14.resolve_left (not_not_intro hv),
      unleased := fun hv hl => h15.resolve_left (by simp [hv, hl]),
      closed := fun h => h16.resolve_left (by simp [h]),
      peerClosed := fun h => h17.resolve_left (by simp [h]),
      endSent := fun h => h18.resolve_left (by simp [h]),
      ended := fun h => h19.resolve_left (by simp [h]),
      pendingEmpty := fun h => h20.resolve_left (by simp [h]),
      pendingOk := h21, rejectedOk := h22, own := h23 }
  · intro h
    exact ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨h.lastLo,
      h.lastHi⟩,
      h.lastMem⟩,
      (Classical.em (v ∈ st.leased)).elim (fun hv => .inr (h.leasedV hv)) .inl⟩,
      (Classical.em (v ∈ st.disposed)).elim (fun hv => .inr (h.disposedV hv)) .inl⟩,
      h.nextIdNonneg⟩,
      (decide_eq_decide.mpr h.has).trans (Bool.decide_and _ _)⟩,
      h.keys⟩,
      h.leasedRange⟩,
      h.disposedLeased⟩,
      (Classical.em (v ∈ st.s.vms)).elim (fun hv => .inr (h.refAsked hv)) .inl⟩,
      (Classical.em (v ∈ st.s.vms)).elim (fun hv => .inr fun w hw => (Classical.em (w = v)).elim (fun e => .inl (not_not_intro e)) (fun ne => .inr (h.refUnique hv w hw ne))) .inl⟩,
      h.askedHas⟩,
      (Classical.em (v ∈ st.disposed)).elim (fun hv => .inr (h.disposing hv)) .inl⟩,
      (by by_cases ha : v ∈ st.s.vms <;> by_cases hb : v ∈ st.leased <;> simp [ha, hb, h.unleased])⟩,
      (by cases e : st.s.closed; exact .inl rfl; exact .inr (h.closed e))⟩,
      (by cases e : st.s.peerClosed; exact .inl rfl; exact .inr (h.peerClosed e))⟩,
      (by cases e : st.endSent; exact .inl rfl; exact .inr (h.endSent e))⟩,
      (by cases e : st.s.ended; exact .inl rfl; exact .inr (h.ended e))⟩,
      (by cases e : st.s.peerClosed; exact .inl rfl; exact .inr (h.pendingEmpty e))⟩,
      h.pendingOk⟩,
      h.rejectedOk⟩,
      h.own⟩

/-- The end of the stream was sent only once the channel closed. -/
theorem invS_endSent {st : SessionState} {job : JobRequestsState} {pool : ByVmPoolEventsState}
    {process : HostShared} {wire : ByVmHostFramesState} {v : Int} (h : invS st job pool process wire v = true)
    (he : st.endSent = true) : st.chanClosed = true := by
  unfold «by_vm::inv_HostSession» at h
  simp only [Bool.and_eq_true] at h
  have := h.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.2
  simp_all

/-- The invariant holds once the channel closes, and the session with it (the rest of its skeleton as it
was), whether or not the end of the stream was sent. -/
theorem invS_close {st : SessionState} {job : JobRequestsState} (pool : ByVmPoolEventsState)
    (process : HostShared) (wire : ByVmHostFramesState) (v : Int) (s' : Session) (c : Bool)
    (hs : Skel { s' with closed := st.s.closed } st.s) (hcl : s'.closed = true)
    (hc : c = (st.chanClosed || !st.s.closed)) (h : invS st job pool process wire v = true) :
    ∀ e, invS { st with s := s', chanClosed := c, endSent := e } job pool process wire v = true := by
  intro e
  have hk : ∀ k, k ∈ s'.vms ↔ k ∈ st.s.vms := hs.keys
  have hr : ∀ k, (Quint.Map.get s'.vms k).ref = (Quint.Map.get st.s.vms k).ref := hs.ref
  have hd : ∀ k, (Quint.Map.get s'.vms k).disposing = (Quint.Map.get st.s.vms k).disposing := hs.disposing
  have hn : s'.nextId = st.s.nextId := hs.nextId
  have hp : s'.pending = st.s.pending := hs.pending
  have hrj : s'.rejected = st.s.rejected := hs.rejected
  have hpc : s'.peerClosed = st.s.peerClosed := hs.peerClosed
  have hen : s'.ended = st.s.ended := hs.ended
  rw [invS_iff] at h ⊢
  -- The channel is closed now: it was if the session was, and closing closes it otherwise.
  have hct : c = true := by
    cases hsc : st.s.closed
    · rw [hc, hsc]; exact Bool.or_true _
    · rw [hc, h.closed hsc]; rfl
  exact {
    lastLo := h.lastLo
    lastHi := hn ▸ h.lastHi
    lastMem := h.lastMem
    leasedV := h.leasedV
    disposedV := h.disposedV
    nextIdNonneg := hn ▸ h.nextIdNonneg
    has := (hk v).trans (hn ▸ h.has)
    keys := fun w hw => hn ▸ h.keys w ((hk w).mp hw)
    leasedRange := h.leasedRange
    disposedLeased := h.disposedLeased
    refAsked := fun hv => (hr v) ▸ h.refAsked ((hk v).mp hv)
    refUnique := fun hv w hw hne => by
      rw [hr w, hr v]; exact h.refUnique ((hk v).mp hv) w ((hk w).mp hw) hne
    askedHas := fun r hra => by
      obtain ⟨w, hw, he⟩ := h.askedHas r hra
      exact ⟨w, (hk w).mpr hw, (hr w).trans he⟩
    disposing := fun hdv => (hd v) ▸ h.disposing hdv
    unleased := fun _ _ => hct
    closed := fun _ => hct
    peerClosed := fun _ => hct
    endSent := fun _ => hct
    ended := fun _ => hcl
    pendingEmpty := fun hpe => by rw [hp]; exact h.pendingEmpty (hpc ▸ hpe)
    pendingOk := fun req hq => (hk _).mpr (h.pendingOk req (hp ▸ hq))
    rejectedOk := fun req hq => (hk _).mpr (h.rejectedOk req (hrj ▸ hq))
    own := hrj ▸ h.own }

/-- The invariant reads nothing of the pool, the host's process, or its frames. -/
theorem invS_env (st : SessionState) (job : JobRequestsState) (pool pool' : ByVmPoolEventsState)
    (process process' : HostShared) (wire wire' : ByVmHostFramesState) (v : Int) :
    invS st job pool process wire v = invS st job pool' process' wire' v := rfl

/-- Ending the host: the invariant holds after, the end of the stream is sent if the channel was open,
and nothing else the view sees changes. -/
theorem end_step (st : SessionState) (e : Ending) {job job' : JobRequestsState} (pool : ByVmPoolEventsState)
    (process : HostShared) (wire : ByVmHostFramesState) (v : Int) (hjob : job'.asked = job.asked)
    (hinv : invS st job pool process wire v = true) :
    invS (stepOnWith st («host_session::end» (input st st.s) e)).s job' pool process wire v = true ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.leased = st.leased ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.disposed = st.disposed ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.endSent = (st.endSent || !st.chanClosed) ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).out.toHost =
        (if st.chanClosed = true then [] else [ToHostFrame.ToHostEnd]) ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.chanClosed = true := by
  obtain ⟨hst, hout⟩ := stepOnWith_silent st st.s _ (silent_end (input st st.s) e)
  obtain ⟨hsk, hcl, hch⟩ := end_s (input st st.s) e
  have hchan : («host_session::end» (input st st.s) e).chanClosed = true := by
    rw [hch]
    show (st.chanClosed || !st.s.closed) = true
    -- An open channel's session is not closed.
    cases hc : st.chanClosed
    · have hsc : st.s.closed = false :=
        Bool.eq_false_iff.mpr fun h => Bool.false_ne_true (hc ▸ ((invS_iff _ _ _ _ _ _).mp hinv).closed h)
      rw [hsc]; rfl
    · rfl
  have hclosing : ((«host_session::end» (input st st.s) e).chanClosed && !st.chanClosed) = !st.chanClosed := by
    rw [hchan]; rfl
  have hinv0 : invS st job' pool process wire v = true :=
    (invS_congr pool process wire v (Skel.rfl' _) rfl rfl rfl rfl rfl rfl hjob).trans hinv
  rw [hst, hout, hclosing]
  refine ⟨invS_close pool process wire v _ _ hsk hcl hch hinv0 _, rfl, rfl, rfl, ?_, hchan⟩
  cases st.chanClosed <;> rfl

/-- Once the channel is open, the end of the stream was not sent. -/
theorem endSent_of_open {st : SessionState} {job : JobRequestsState} {pool : ByVmPoolEventsState}
    {process : HostShared} {wire : ByVmHostFramesState} {v : Int} (h : invS st job pool process wire v = true)
    (hc : st.chanClosed = false) : st.endSent = false :=
  Bool.eq_false_iff.mpr fun he => by have := invS_endSent h he; rw [hc] at this; exact Bool.false_ne_true this

/-- Requests answered: the invariant holds with fewer waiting. -/
theorem InvP.sub {st : SessionState} {job : JobRequestsState} {v : Int} {s' : Session} (hv : InvP st job v)
    (hs : Sub s' st.s) : InvP { st with s := s' } job v where
  lastLo := hv.lastLo
  lastHi := Int.lt_of_lt_of_le hv.lastHi (Int.le_of_eq hs.nextId.symm)
  lastMem := hv.lastMem
  leasedV := hv.leasedV
  disposedV := hv.disposedV
  nextIdNonneg := Int.le_trans hv.nextIdNonneg (Int.le_of_eq hs.nextId.symm)
  has := by show v ∈ s'.vms ↔ 0 ≤ v ∧ v < s'.nextId; rw [hs.keys, hs.nextId]; exact hv.has
  keys := fun w hw => by show 0 ≤ w ∧ w < s'.nextId; rw [hs.nextId]; exact hv.keys w ((hs.keys w).mp hw)
  leasedRange := hv.leasedRange
  disposedLeased := hv.disposedLeased
  refAsked := fun h => by
    show (Quint.Map.get s'.vms v).ref ∈ job.asked; rw [hs.ref]; exact hv.refAsked ((hs.keys v).mp h)
  refUnique := fun h w hw hne => by
    show (Quint.Map.get s'.vms w).ref ≠ (Quint.Map.get s'.vms v).ref
    rw [hs.ref, hs.ref]; exact hv.refUnique ((hs.keys v).mp h) w ((hs.keys w).mp hw) hne
  askedHas := fun r hr => let ⟨w, hw, he⟩ := hv.askedHas r hr; ⟨w, (hs.keys w).mpr hw, (hs.ref w).trans he⟩
  disposing := fun h => (hs.disposing v).trans (hv.disposing h)
  unleased := fun h hl => hv.unleased ((hs.keys v).mp h) hl
  closed := fun h => hv.closed (hs.closed.symm.trans h)
  peerClosed := fun h => hv.peerClosed (hs.peerClosed.symm.trans h)
  endSent := hv.endSent
  ended := fun h => hs.closed.trans (hv.ended (hs.ended.symm.trans h))
  pendingEmpty := fun h => hs.pendingNil (hv.pendingEmpty (hs.peerClosed.symm.trans h))
  pendingOk := fun req hq => (hs.keys _).mpr (hv.pendingOk req (hs.pending req hq))
  rejectedOk := fun req hq => (hs.keys _).mpr (hv.rejectedOk req (by rw [← hs.rejected]; exact hq))
  own := by
    show (st.own = [] ∧ s'.rejected = []) ∨ (st.own = [.SSettle] ∧ s'.rejected ≠ [])
    rw [hs.rejected]; exact hv.own

/-- The channel closed by the host's end of its stream. -/
theorem InvP.chanClose {st : SessionState} {job : JobRequestsState} {v : Int} (hv : InvP st job v) :
    InvP { st with chanClosed := true } job v :=
  { hv with unleased := fun _ _ => rfl, closed := fun _ => rfl, peerClosed := fun _ => rfl, endSent := fun _ => rfl }

theorem with_chanClosed (x : SessionState) (h : x.chanClosed = true) : { x with chanClosed := true } = x := by
  cases x; cases h; rfl

/-- Every request waiting failed at once: the session's posts to itself and its failed requests stay in
step. -/
theorem own_shut {st : SessionState} {job : JobRequestsState} {v : Int} (hv : InvP st job v) :
    ((st.own ++ if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else []) = [] ∧
        st.s.rejected ++ st.s.pending = []) ∨
      ((st.own ++ if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else []) = [.SSettle] ∧
        st.s.rejected ++ st.s.pending ≠ []) := by
  by_cases hp : st.s.pending = []
  · have hc : ¬(st.s.rejected = [] ∧ st.s.pending ≠ []) := fun h => h.2 hp
    rw [ite_eq_right hc, hp, List.append_nil, List.append_nil]; exact hv.own
  · have hne : st.s.rejected ++ st.s.pending ≠ [] := fun h => hp (List.append_eq_nil_iff.mp h).2
    refine .inr ⟨?_, hne⟩
    rcases hv.own with ⟨ho, hr⟩ | ⟨ho, hr⟩
    · rw [ite_eq_left ⟨hr, hp⟩, ho]; rfl
    · rw [ite_eq_right (fun h => hr h.1), ho]; rfl

/-- The session shut: the channel closed, nothing waits, and the requests that waited failed. -/
theorem InvP.shut {st : SessionState} {job : JobRequestsState} {v : Int} (hv : InvP st job v) (s' : Session)
    (own' : List SMsg) (e : Bool) (hk : ∀ k, k ∈ s'.vms ↔ k ∈ st.s.vms)
    (hr : ∀ k, (Quint.Map.get s'.vms k).ref = (Quint.Map.get st.s.vms k).ref)
    (hd : ∀ k, (Quint.Map.get s'.vms k).disposing = (Quint.Map.get st.s.vms k).disposing)
    (hn : s'.nextId = st.s.nextId) (hcl : s'.closed = true) (hp : s'.pending = [])
    (hrj : ∀ x ∈ s'.rejected, x ∈ st.s.rejected ∨ x ∈ st.s.pending)
    (hown : (own' = [] ∧ s'.rejected = []) ∨ (own' = [.SSettle] ∧ s'.rejected ≠ [])) :
    InvP { st with s := s', chanClosed := true, own := own', endSent := e } job v where
  lastLo := hv.lastLo
  lastHi := Int.lt_of_lt_of_le hv.lastHi (Int.le_of_eq hn.symm)
  lastMem := hv.lastMem
  leasedV := hv.leasedV
  disposedV := hv.disposedV
  nextIdNonneg := Int.le_trans hv.nextIdNonneg (Int.le_of_eq hn.symm)
  has := by show v ∈ s'.vms ↔ 0 ≤ v ∧ v < s'.nextId; rw [hk, hn]; exact hv.has
  keys := fun w hw => by show 0 ≤ w ∧ w < s'.nextId; rw [hn]; exact hv.keys w ((hk w).mp hw)
  leasedRange := hv.leasedRange
  disposedLeased := hv.disposedLeased
  refAsked := fun h => by
    show (Quint.Map.get s'.vms v).ref ∈ job.asked; rw [hr]; exact hv.refAsked ((hk v).mp h)
  refUnique := fun h w hw hne => by
    show (Quint.Map.get s'.vms w).ref ≠ (Quint.Map.get s'.vms v).ref
    rw [hr, hr]; exact hv.refUnique ((hk v).mp h) w ((hk w).mp hw) hne
  askedHas := fun r hra => let ⟨w, hw, he⟩ := hv.askedHas r hra; ⟨w, (hk w).mpr hw, (hr w).trans he⟩
  disposing := fun h => (hd v).trans (hv.disposing h)
  unleased := fun _ _ => rfl
  closed := fun _ => rfl
  peerClosed := fun _ => rfl
  endSent := fun _ => rfl
  ended := fun _ => hcl
  pendingEmpty := fun _ => hp
  pendingOk := fun req hq => absurd (show req ∈ s'.pending from hq) (by rw [hp]; exact List.not_mem_nil)
  rejectedOk := fun req hq => (hk _).mpr ((hrj req hq).elim (hv.rejectedOk req) (hv.pendingOk req))
  own := hown

/-- `settle` read: the failed requests' handlers ran, none is left, and nothing is posted to itself. -/
theorem InvP.settle {st : SessionState} {job : JobRequestsState} {v : Int} {s' : Session} (hv : InvP st job v)
    (hs : Skel s' { st.s with rejected := [] }) : InvP { st with own := [], s := s' } job v where
  lastLo := hv.lastLo
  lastHi := Int.lt_of_lt_of_le hv.lastHi (Int.le_of_eq hs.nextId.symm)
  lastMem := hv.lastMem
  leasedV := hv.leasedV
  disposedV := hv.disposedV
  nextIdNonneg := Int.le_trans hv.nextIdNonneg (Int.le_of_eq hs.nextId.symm)
  has := by show v ∈ s'.vms ↔ 0 ≤ v ∧ v < s'.nextId; rw [hs.keys, hs.nextId]; exact hv.has
  keys := fun w hw => by show 0 ≤ w ∧ w < s'.nextId; rw [hs.nextId]; exact hv.keys w ((hs.keys w).mp hw)
  leasedRange := hv.leasedRange
  disposedLeased := hv.disposedLeased
  refAsked := fun h => by
    show (Quint.Map.get s'.vms v).ref ∈ job.asked; rw [hs.ref]; exact hv.refAsked ((hs.keys v).mp h)
  refUnique := fun h w hw hne => by
    show (Quint.Map.get s'.vms w).ref ≠ (Quint.Map.get s'.vms v).ref
    rw [hs.ref, hs.ref]; exact hv.refUnique ((hs.keys v).mp h) w ((hs.keys w).mp hw) hne
  askedHas := fun r hr => let ⟨w, hw, he⟩ := hv.askedHas r hr; ⟨w, (hs.keys w).mpr hw, (hs.ref w).trans he⟩
  disposing := fun h => (hs.disposing v).trans (hv.disposing h)
  unleased := fun h hl => hv.unleased ((hs.keys v).mp h) hl
  closed := fun h => hv.closed (hs.closed.symm.trans h)
  peerClosed := fun h => hv.peerClosed (hs.peerClosed.symm.trans h)
  endSent := hv.endSent
  ended := fun h => hs.closed.trans (hv.ended (hs.ended.symm.trans h))
  pendingEmpty := fun h => hs.pending.trans (hv.pendingEmpty (hs.peerClosed.symm.trans h))
  pendingOk := fun req hq => (hs.keys _).mpr (hv.pendingOk req (by rw [← show s'.pending = st.s.pending from hs.pending]; exact hq))
  rejectedOk := fun req hq => absurd (show req ∈ s'.rejected from hq) (by rw [hs.rejected]; exact List.not_mem_nil)
  own := .inl ⟨rfl, hs.rejected⟩

/-- The invariant reads of the job only the leases asked. -/
theorem InvP.ofJob {st : SessionState} {job job' : JobRequestsState} {v : Int} (hv : InvP st job v)
    (hjob : job'.asked = job.asked) : InvP st job' v :=
  { hv with
    refAsked := fun h => hjob ▸ hv.refAsked h
    askedHas := fun r hr => hv.askedHas r (hjob ▸ hr) }

/-! ## Disposing of a lease's VM -/

/-- Marking a VM as being disposed of. -/
def markDisposing (x : SVm) : SVm := { x with disposing := true }

theorem mem_setBy_of_mem {m : Std.ExtTreeMap Int SVm compare} {i : Int} (f : SVm → SVm) (hi : i ∈ m) (k : Int) :
    k ∈ Quint.Map.setBy m i f ↔ k ∈ m := by
  rw [Quint.Map.mem_setBy]
  exact ⟨fun h => h.elim (fun e => e ▸ hi) (fun h => h), Or.inr⟩

theorem disposing_markDisposing (m : Std.ExtTreeMap Int SVm compare) (i k : Int) :
    (Quint.Map.get (Quint.Map.setBy m i markDisposing) k).disposing =
      (if i = k then true else (Quint.Map.get m k).disposing) := by
  rw [Quint.Map.get_setBy]; split <;> rfl

theorem mem_union_single (s : Std.ExtTreeSet Int compare) (i k : Int) :
    k ∈ Quint.Set.union s (Quint.Set.ofList [i]) ↔ k ∈ s ∨ k = i := by
  simp

/-- A VM the session has, and asked the host to lease, once the channel is open. -/
theorem leased_of_open {st : SessionState} {job : JobRequestsState} {i : Int} (hi : InvP st job i)
    (hid : i ∈ st.s.vms) (hcc : st.chanClosed = false) : i ∈ st.leased :=
  Classical.byContradiction fun hn => by
    have := hi.unleased hid hn
    rw [hcc] at this
    exact Bool.false_ne_true this

/-- The request to dispose of VM `i` sent: it is being disposed of, the request waits, and the host was
asked. The invariant at the view, from its own and VM `i`'s. -/
theorem dispose_open {st : SessionState} {job job' : JobRequestsState} {v i : Int}
    (hjob : job'.asked = job.asked) (hv : InvP st job v) (hiv : InvP st job i) (hid : i ∈ st.s.vms)
    (hcc : st.chanClosed = false) :
    InvP { st with s := { st.s with vms := Quint.Map.setBy st.s.vms i markDisposing, peerClosed := false,
                                    pending := st.s.pending ++ [.DisposeReq i] },
                   chanClosed := false,
                   disposed := Quint.Set.union st.disposed (Quint.Set.ofList [i]) } job' v := by
  have hk := mem_setBy_of_mem markDisposing hid
  have hr : ∀ k, (Quint.Map.get (Quint.Map.setBy st.s.vms i markDisposing) k).ref =
      (Quint.Map.get st.s.vms k).ref := fun k => ref_setBy _ _ _ _ (fun _ => rfl)
  have hil := leased_of_open hiv hid hcc
  exact {
    lastLo := hv.lastLo
    lastHi := hv.lastHi
    lastMem := hv.lastMem
    leasedV := hv.leasedV
    disposedV := fun h => ((mem_union_single _ _ _).mp h).elim hv.disposedV (fun e => e ▸ hil)
    nextIdNonneg := hv.nextIdNonneg
    has := (hk v).trans hv.has
    keys := fun w hw => hv.keys w ((hk w).mp hw)
    leasedRange := hv.leasedRange
    disposedLeased := fun w hw => ((mem_union_single _ _ _).mp hw).elim (hv.disposedLeased w) (fun e => e ▸ hil)
    refAsked := fun h => by rw [hr, hjob]; exact hv.refAsked ((hk v).mp h)
    refUnique := fun h w hw hne => by rw [hr, hr]; exact hv.refUnique ((hk v).mp h) w ((hk w).mp hw) hne
    askedHas := fun r hra => by
      obtain ⟨w, hw, he⟩ := hv.askedHas r (hjob ▸ hra)
      exact ⟨w, (hk w).mpr hw, (hr w).trans he⟩
    disposing := fun h => by
      rw [disposing_markDisposing]
      split
      · rfl
      · rename_i hne
        exact hv.disposing (((mem_union_single _ _ _).mp h).resolve_right (fun e => hne e.symm))
    unleased := fun h hl => hcc ▸ hv.unleased ((hk v).mp h) hl
    closed := fun h => hcc ▸ hv.closed h
    peerClosed := fun h => absurd h Bool.false_ne_true
    endSent := fun h => hcc ▸ hv.endSent h
    ended := hv.ended
    pendingEmpty := fun h => absurd h Bool.false_ne_true
    pendingOk := fun req hq => by
      rcases List.mem_append.mp hq with hq | hq
      · exact (hk _).mpr (hv.pendingOk req hq)
      · rw [List.mem_singleton.mp hq]; exact (hk i).mpr hid
    rejectedOk := fun req hq => (hk _).mpr (hv.rejectedOk req hq)
    own := hv.own }

/-- `settle` posted with the first request that fails: the session's posts to itself and its failed
requests stay in step. -/
theorem own_fail {st : SessionState} {job : JobRequestsState} {v : Int} (hv : InvP st job v) (extra : List Req)
    (hx : extra ≠ []) :
    ((if st.s.rejected = [] then st.own ++ [SMsg.SSettle] else st.own) = [] ∧ st.s.rejected ++ extra = []) ∨
      ((if st.s.rejected = [] then st.own ++ [SMsg.SSettle] else st.own) = [.SSettle] ∧
        st.s.rejected ++ extra ≠ []) := by
  refine .inr ⟨?_, by simp [hx]⟩
  rcases hv.own with ⟨ho, hr⟩ | ⟨ho, hr⟩
  · rw [ite_eq_left hr, ho]; rfl
  · rw [ite_eq_right hr, ho]

/-- The request to dispose of VM `i` failed at once, as the session is closing. -/
theorem dispose_closing {st : SessionState} {job job' : JobRequestsState} {v i : Int}
    (hjob : job'.asked = job.asked) (hv : InvP st job v) (hid : i ∈ st.s.vms) (hpc : st.s.peerClosed = true) :
    InvP { st with s := { st.s with vms := Quint.Map.setBy st.s.vms i markDisposing, peerClosed := true,
                                    rejected := st.s.rejected ++ [.DisposeReq i] },
                   own := if st.s.rejected = [] then st.own ++ [SMsg.SSettle] else st.own } job' v := by
  have hk := mem_setBy_of_mem markDisposing hid
  have hr : ∀ k, (Quint.Map.get (Quint.Map.setBy st.s.vms i markDisposing) k).ref =
      (Quint.Map.get st.s.vms k).ref := fun k => ref_setBy _ _ _ _ (fun _ => rfl)
  exact {
    lastLo := hv.lastLo, lastHi := hv.lastHi, lastMem := hv.lastMem, leasedV := hv.leasedV,
    disposedV := hv.disposedV, nextIdNonneg := hv.nextIdNonneg
    has := (hk v).trans hv.has
    keys := fun w hw => hv.keys w ((hk w).mp hw)
    leasedRange := hv.leasedRange, disposedLeased := hv.disposedLeased
    refAsked := fun h => by rw [hr, hjob]; exact hv.refAsked ((hk v).mp h)
    refUnique := fun h w hw hne => by rw [hr, hr]; exact hv.refUnique ((hk v).mp h) w ((hk w).mp hw) hne
    askedHas := fun r hra => by
      obtain ⟨w, hw, he⟩ := hv.askedHas r (hjob ▸ hra)
      exact ⟨w, (hk w).mpr hw, (hr w).trans he⟩
    disposing := fun h => by
      rw [disposing_markDisposing]; split
      · rfl
      · exact hv.disposing h
    unleased := fun h hl => hv.unleased ((hk v).mp h) hl
    closed := hv.closed, peerClosed := fun _ => hv.peerClosed hpc, endSent := hv.endSent, ended := hv.ended
    pendingEmpty := fun _ => hv.pendingEmpty hpc
    pendingOk := fun req hq => (hk _).mpr (hv.pendingOk req hq)
    rejectedOk := fun req hq => by
      rcases List.mem_append.mp hq with hq | hq
      · exact (hk _).mpr (hv.rejectedOk req hq)
      · rw [List.mem_singleton.mp hq]; exact (hk i).mpr hid
    own := own_fail hv _ (List.cons_ne_nil _ _) }

/-- The request to dispose of VM `i` could not be sent, as the channel closed: every request waiting
fails with it, and the session closes. -/
theorem dispose_chanClosed {st : SessionState} {job job' : JobRequestsState} {v i : Int}
    (hjob : job'.asked = job.asked) (hv : InvP st job v) (hid : i ∈ st.s.vms) :
    InvP { st with s := { st.s with vms := Quint.Map.setBy st.s.vms i markDisposing, closed := true,
                                    peerClosed := true, pending := [],
                                    rejected := st.s.rejected ++ (st.s.pending ++ [.DisposeReq i]) },
                   chanClosed := true,
                   own := if st.s.rejected = [] ∧ st.s.pending ++ [.DisposeReq i] ≠ [] then st.own ++ [SMsg.SSettle]
                          else st.own } job' v := by
  have hk := mem_setBy_of_mem markDisposing hid
  have hr : ∀ k, (Quint.Map.get (Quint.Map.setBy st.s.vms i markDisposing) k).ref =
      (Quint.Map.get st.s.vms k).ref := fun k => ref_setBy _ _ _ _ (fun _ => rfl)
  exact {
    lastLo := hv.lastLo, lastHi := hv.lastHi, lastMem := hv.lastMem, leasedV := hv.leasedV,
    disposedV := hv.disposedV, nextIdNonneg := hv.nextIdNonneg
    has := (hk v).trans hv.has
    keys := fun w hw => hv.keys w ((hk w).mp hw)
    leasedRange := hv.leasedRange, disposedLeased := hv.disposedLeased
    refAsked := fun h => by rw [hr, hjob]; exact hv.refAsked ((hk v).mp h)
    refUnique := fun h w hw hne => by rw [hr, hr]; exact hv.refUnique ((hk v).mp h) w ((hk w).mp hw) hne
    askedHas := fun r hra => by
      obtain ⟨w, hw, he⟩ := hv.askedHas r (hjob ▸ hra)
      exact ⟨w, (hk w).mpr hw, (hr w).trans he⟩
    disposing := fun h => by
      rw [disposing_markDisposing]; split
      · rfl
      · exact hv.disposing h
    unleased := fun _ _ => rfl
    closed := fun _ => rfl
    peerClosed := fun _ => rfl
    endSent := fun _ => rfl
    ended := fun _ => rfl
    pendingEmpty := fun _ => rfl
    pendingOk := fun _ hq => absurd hq (List.not_mem_nil)
    rejectedOk := fun req hq => by
      rcases List.mem_append.mp hq with hq | hq
      · exact (hk _).mpr (hv.rejectedOk req hq)
      rcases List.mem_append.mp hq with hq | hq
      · exact (hk _).mpr (hv.pendingOk req hq)
      · rw [List.mem_singleton.mp hq]; exact (hk i).mpr hid
    own := by
      have hx : st.s.pending ++ [Req.DisposeReq i] ≠ [] := by simp
      simp only [hx, ne_eq, not_false_eq_true, and_true]
      exact own_fail hv _ hx }

/-! ## Leasing a VM

Session `a` has the VM numbered `nextId` too, for the job's lease `r` (`NewVm`); the job asked lease `r`
now, a new one. What the invariant says of the session's VMs holds of `a`, from the invariant at the view,
and at each VM for the lease's ref being new. -/

section Lease

variable {st : SessionState} {job job' : JobRequestsState} {a : Session} {r v : Int}

theorem lease_old (hn : NewVm a st.s r) {k : Int} (h : k ∈ st.s.vms) : k ∈ a.vms := (hn.keys k).mpr (.inl h)

theorem lease_new (hn : NewVm a st.s r) : st.s.nextId ∈ a.vms := (hn.keys _).mpr (.inr rfl)

theorem lease_lastHi (hn : NewVm a st.s r) (hv : InvP st job v) : st.lastLeased < a.nextId := by
  rw [hn.nextId]; have := hv.lastHi; omega

theorem lease_nextIdNonneg (hn : NewVm a st.s r) (hv : InvP st job v) : 0 ≤ a.nextId := by
  rw [hn.nextId]; have := hv.nextIdNonneg; omega

theorem lease_has (hn : NewVm a st.s r) (hv : InvP st job v) : v ∈ a.vms ↔ 0 ≤ v ∧ v < a.nextId := by
  rw [hn.keys, hv.has, hn.nextId]
  constructor
  · rintro (⟨h1, h2⟩ | h)
    · exact ⟨h1, by omega⟩
    · have := hv.nextIdNonneg; exact ⟨by omega, by omega⟩
  · rintro ⟨h1, h2⟩
    by_cases h : v = st.s.nextId
    · exact .inr h
    · exact .inl ⟨h1, by omega⟩

theorem lease_keys (hn : NewVm a st.s r) (hv : InvP st job v) : ∀ w ∈ a.vms, 0 ≤ w ∧ w < a.nextId := by
  intro w hw
  rw [hn.nextId]
  rcases (hn.keys w).mp hw with h | h
  · have := hv.keys w h; omega
  · have := hv.nextIdNonneg; omega

theorem lease_refAsked (hn : NewVm a st.s r) (hjob : ∀ x, x ∈ job'.asked ↔ x ∈ job.asked ∨ x = r)
    (hv : InvP st job v) : v ∈ a.vms → (Quint.Map.get a.vms v).ref ∈ job'.asked := fun h => by
  rw [hn.ref, hjob]
  by_cases hvn : v = st.s.nextId
  · rw [ite_eq_left hvn]; exact .inr rfl
  · rw [ite_eq_right hvn]; exact .inl (hv.refAsked (((hn.keys v).mp h).resolve_right hvn))

/-- The lease's ref is new: no VM the session had is for it. -/
theorem lease_refUnique (hn : NewVm a st.s r) (hr : r ∉ job.asked)
    (hasked : ∀ w ∈ st.s.vms, (Quint.Map.get st.s.vms w).ref ∈ job.asked) (hv : InvP st job v) :
    v ∈ a.vms → ∀ w ∈ a.vms, w ≠ v → (Quint.Map.get a.vms w).ref ≠ (Quint.Map.get a.vms v).ref := by
  intro h w hw hne
  rw [hn.ref, hn.ref]
  by_cases hvn : v = st.s.nextId
  · have hwn : w ≠ st.s.nextId := fun e => hne (e.trans hvn.symm)
    rw [ite_eq_right hwn, ite_eq_left hvn]
    exact fun e => hr (e ▸ hasked w (((hn.keys w).mp hw).resolve_right hwn))
  · have hv' := ((hn.keys v).mp h).resolve_right hvn
    rw [ite_eq_right hvn]
    by_cases hwn : w = st.s.nextId
    · rw [ite_eq_left hwn]; exact fun e => hr (e ▸ hv.refAsked hv')
    · rw [ite_eq_right hwn]
      exact hv.refUnique hv' w (((hn.keys w).mp hw).resolve_right hwn) hne

theorem lease_askedHas (hn : NewVm a st.s r) (hjob : ∀ x, x ∈ job'.asked ↔ x ∈ job.asked ∨ x = r)
    (hv : InvP st job v) : ∀ x ∈ job'.asked, ∃ w ∈ a.vms, (Quint.Map.get a.vms w).ref = x := by
  intro x hx
  rcases (hjob x).mp hx with hx | hx
  · obtain ⟨w, hw, he⟩ := hv.askedHas x hx
    have hwn : w ≠ st.s.nextId := fun e => by have := hv.keys w hw; omega
    exact ⟨w, lease_old hn hw, by rw [hn.ref, ite_eq_right hwn]; exact he⟩
  · exact ⟨st.s.nextId, lease_new hn, by rw [hn.ref, ite_eq_left rfl]; exact hx.symm⟩

/-- A VM disposed of was leased before, so it is not the new one. -/
theorem lease_disposing (hn : NewVm a st.s r) (hv : InvP st job v) :
    v ∈ st.disposed → (Quint.Map.get a.vms v).disposing = true := fun h => by
  have hvn : v ≠ st.s.nextId := fun e => by
    have := hv.leasedV (hv.disposedV h); have := hv.lastHi; omega
  rw [hn.disposing v hvn]; exact hv.disposing h

/-- The lease failed at once, as the session is closing: its VM ended, and the request with `settle`. -/
theorem lease_closing (hn : NewVm a st.s r) (hjob : ∀ x, x ∈ job'.asked ↔ x ∈ job.asked ∨ x = r)
    (hr : r ∉ job.asked) (hasked : ∀ w ∈ st.s.vms, (Quint.Map.get st.s.vms w).ref ∈ job.asked)
    (hv : InvP st job v) (hpc : st.s.peerClosed = true) :
    InvP { st with s := { a with rejected := st.s.rejected ++ [.LeaseReq st.s.nextId] },
                   own := if st.s.rejected = [] then st.own ++ [SMsg.SSettle] else st.own } job' v where
  lastLo := hv.lastLo
  lastHi := (lease_lastHi hn hv :)
  lastMem := hv.lastMem
  leasedV := hv.leasedV
  disposedV := hv.disposedV
  nextIdNonneg := (lease_nextIdNonneg hn hv :)
  has := (lease_has hn hv :)
  keys := (lease_keys hn hv :)
  leasedRange := hv.leasedRange
  disposedLeased := hv.disposedLeased
  refAsked := (lease_refAsked hn hjob hv :)
  refUnique := (lease_refUnique hn hr hasked hv :)
  askedHas := (lease_askedHas hn hjob hv :)
  disposing := (lease_disposing hn hv :)
  unleased := fun _ _ => hv.peerClosed hpc
  closed := fun _ => hv.peerClosed hpc
  peerClosed := fun _ => hv.peerClosed hpc
  endSent := hv.endSent
  ended := fun h => hn.closed.trans (hv.ended (hn.ended.symm.trans h))
  pendingEmpty := fun _ => hn.pending.trans (hv.pendingEmpty hpc)
  pendingOk := fun req hq => (lease_old hn (hv.pendingOk req (by rw [← hn.pending]; exact hq)) :)
  rejectedOk := fun req hq => by
    rcases List.mem_append.mp hq with hq | hq
    · exact (lease_old hn (hv.rejectedOk req hq) :)
    · rw [List.mem_singleton.mp hq]; exact (lease_new hn :)
  own := own_fail hv _ (List.cons_ne_nil _ _)

/-- The lease could not be asked, as the channel closed: every request waiting fails with it, and the
session closes. -/
theorem lease_chanClosed (hn : NewVm a st.s r) (hjob : ∀ x, x ∈ job'.asked ↔ x ∈ job.asked ∨ x = r)
    (hr : r ∉ job.asked) (hasked : ∀ w ∈ st.s.vms, (Quint.Map.get st.s.vms w).ref ∈ job.asked)
    (hv : InvP st job v) :
    InvP { st with s := { a with closed := true, peerClosed := true, pending := [],
                                 rejected := st.s.rejected ++ (st.s.pending ++ [.LeaseReq st.s.nextId]) },
                   chanClosed := true,
                   own := if st.s.rejected = [] ∧ st.s.pending ++ [.LeaseReq st.s.nextId] ≠ [] then
                            st.own ++ [SMsg.SSettle] else st.own } job' v where
  lastLo := hv.lastLo
  lastHi := (lease_lastHi hn hv :)
  lastMem := hv.lastMem
  leasedV := hv.leasedV
  disposedV := hv.disposedV
  nextIdNonneg := (lease_nextIdNonneg hn hv :)
  has := (lease_has hn hv :)
  keys := (lease_keys hn hv :)
  leasedRange := hv.leasedRange
  disposedLeased := hv.disposedLeased
  refAsked := (lease_refAsked hn hjob hv :)
  refUnique := (lease_refUnique hn hr hasked hv :)
  askedHas := (lease_askedHas hn hjob hv :)
  disposing := (lease_disposing hn hv :)
  unleased := fun _ _ => rfl
  closed := fun _ => rfl
  peerClosed := fun _ => rfl
  endSent := fun _ => rfl
  ended := fun _ => rfl
  pendingEmpty := fun _ => rfl
  pendingOk := fun _ hq => absurd hq List.not_mem_nil
  rejectedOk := fun req hq => by
    rcases List.mem_append.mp hq with hq | hq
    · exact (lease_old hn (hv.rejectedOk req hq) :)
    rcases List.mem_append.mp hq with hq | hq
    · exact (lease_old hn (hv.pendingOk req hq) :)
    · rw [List.mem_singleton.mp hq]; exact (lease_new hn :)
  own := by
    have hx : st.s.pending ++ [Req.LeaseReq st.s.nextId] ≠ [] := by simp
    simp only [hx, ne_eq, not_false_eq_true, and_true]
    exact own_fail hv _ hx

/-- The lease asked of the host: VM `nextId` is leased, the last asked, and its request waits. -/
theorem lease_open (hn : NewVm a st.s r) (hjob : ∀ x, x ∈ job'.asked ↔ x ∈ job.asked ∨ x = r)
    (hr : r ∉ job.asked) (hasked : ∀ w ∈ st.s.vms, (Quint.Map.get st.s.vms w).ref ∈ job.asked)
    (hv : InvP st job v) (hpc : st.s.peerClosed = false) (hcc : st.chanClosed = false) :
    InvP { st with s := { a with pending := a.pending ++ [.LeaseReq st.s.nextId] }, chanClosed := false,
                   lastLeased := st.s.nextId,
                   leased := Quint.Set.union st.leased (Quint.Set.ofList [st.s.nextId]) } job' v where
  lastLo := show -1 ≤ st.s.nextId by have := hv.nextIdNonneg; omega
  lastHi := show st.s.nextId < a.nextId by rw [hn.nextId]; omega
  lastMem := .inr ((mem_union_single _ _ _).mpr (.inr rfl))
  leasedV := fun h => show 0 ≤ v ∧ v ≤ st.s.nextId from ((mem_union_single _ _ _).mp h).elim
    (fun h => by have := hv.leasedV h; have := hv.lastHi; omega) (fun e => by have := hv.nextIdNonneg; omega)
  disposedV := fun h => (mem_union_single _ _ _).mpr (.inl (hv.disposedV h))
  nextIdNonneg := (lease_nextIdNonneg hn hv :)
  has := (lease_has hn hv :)
  keys := (lease_keys hn hv :)
  leasedRange := fun w hw => show 0 ≤ w ∧ w ≤ st.s.nextId from ((mem_union_single _ _ _).mp hw).elim
    (fun h => by have := hv.leasedRange w h; have := hv.lastHi; omega) (fun e => by have := hv.nextIdNonneg; omega)
  disposedLeased := fun w hw => (mem_union_single _ _ _).mpr (.inl (hv.disposedLeased w hw))
  refAsked := (lease_refAsked hn hjob hv :)
  refUnique := (lease_refUnique hn hr hasked hv :)
  askedHas := (lease_askedHas hn hjob hv :)
  disposing := (lease_disposing hn hv :)
  unleased := fun h hl => by
    rcases (hn.keys v).mp h with h | h
    · exact hcc ▸ hv.unleased h (fun h' => hl ((mem_union_single _ _ _).mpr (.inl h')))
    · exact absurd ((mem_union_single _ _ _).mpr (.inr h)) hl
  closed := fun h => hcc ▸ hv.closed (hn.closed.symm.trans h)
  peerClosed := fun h => absurd (hn.peerClosed.symm.trans h) (by rw [hpc]; exact Bool.false_ne_true)
  endSent := fun h => hcc ▸ hv.endSent h
  ended := fun h => hn.closed.trans (hv.ended (hn.ended.symm.trans h))
  pendingEmpty := fun h => absurd (hn.peerClosed.symm.trans h) (by rw [hpc]; exact Bool.false_ne_true)
  pendingOk := fun req hq => by
    rcases List.mem_append.mp hq with hq | hq
    · exact (lease_old hn (hv.pendingOk req (by rw [← hn.pending]; exact hq)) :)
    · rw [List.mem_singleton.mp hq]; exact (lease_new hn :)
  rejectedOk := fun req hq => (lease_old hn (hv.rejectedOk req (by rw [← hn.rejected]; exact hq)) :)
  own := show (st.own = [] ∧ a.rejected = []) ∨ (st.own = [.SSettle] ∧ a.rejected ≠ []) by
    rw [hn.rejected]; exact hv.own

end Lease

set_option maxHeartbeats 2000000 in
theorem R_jobIn_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_jobIn_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_jobIn x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire m m2 m3 m4 v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  unfold R_jobIn
  rw [Quint.implies_eq_true]
  intro hacc
  cases m with
  | SGiveUp r =>
    -- Giving a lease up fails it, at most: nothing the view sees.
    have hq := quiet_sGiveUp (input st st.s) r
    obtain ⟨hst, hout⟩ := stepOnWith_quiet' st st.s _ hq
    have hrecv : «session_component::receive_jobIn» st (.SGiveUp r) =
        { (stepOnWith st («host_session::sGiveUp» (input st st.s) r)) with
          s := { st with s := («host_session::sGiveUp» (input st st.s) r).s,
                         gaveUp := Quint.Set.union st.gaveUp (Quint.Set.ofList [r]) } } := by
      unfold «session_component::receive_jobIn»
      rw [stepOn_eq st _ (by simp),
        show «host_session::sessionReceive» (input st st.s) (.SGiveUp r) = «host_session::sGiveUp» (input st st.s) r
          from rfl]
      simp only [hst]
    let st2 : SessionState := { st with s := («host_session::sGiveUp» (input st st.s) r).s,
                                        gaveUp := Quint.Set.union st.gaveUp (Quint.Set.ofList [r]) }
    have hinv' : invS { st with s := («host_session::sGiveUp» (input st st.s) r).s,
                                gaveUp := Quint.Set.union st.gaveUp (Quint.Set.ofList [r]) }
        («job_requests::receive_jobIn» job (.SGiveUp r)) pool process wire v = true :=
      (invS_congr (st := st) (st' := st2) (job := job) pool process wire v hq.skel rfl rfl rfl rfl rfl rfl
        (by simp [«job_requests::receive_jobIn»])).trans hinv
    simp only []
    rw [hrecv]
    simp only [hout, hinv']
    simp [«session_component::accepts_jobIn», «by_vm::alpha_jobToSession», «by_vm::alpha_sessionToJob»,
      Quint.List.foldl, «by_vm::f_HostSession»]
  | SStop =>
    -- Stopping the host closes the channel, and the stream's end is sent if it was open.
    have hrecv : «session_component::receive_jobIn» st .SStop =
        stepOnWith st («host_session::end» (input st st.s) .Stopped) := by
      unfold «session_component::receive_jobIn»; rw [stepOn_eq st _ (by simp)]; rfl
    obtain ⟨hinv', hl, hd, he, hout, -⟩ :=
      end_step st .Stopped (job' := «job_requests::receive_jobIn» job .SStop) pool process wire v rfl hinv
    simp only []
    rw [hrecv]
    generalize stepOnWith st _ = res at hinv' hl hd he hout ⊢
    simp only [Bool.and_eq_true]
    refine ⟨rfl, ⟨⟨hinv', ?_⟩, ?_⟩, ?_⟩
    all_goals
      cases hc : st.chanClosed
      · simp [Quint.List.foldl, hout, hl, hd, he, hc, endSent_of_open hinv hc, «by_vm::alpha_jobToSession», «by_vm::f_HostSession»,
          «by_vm::alpha_c2h», «by_vm_session::may_toHost», «by_vm_session::send_toHost»]
      · simp [Quint.List.foldl, hout, hl, hd, he, hc, «by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
  | SLease r =>
    -- Leasing: VM `nextId` created for the lease, and asked for, or failed if the session is closing.
    have hI := (invS_iff st job pool process wire v).mp hinv
    have hfree : st.s.nextId ∉ st.s.vms := fun h => by have := hI.keys _ h; omega
    have hjob : ∀ x, x ∈ («job_requests::receive_jobIn» job (.SLease r)).asked ↔ x ∈ job.asked ∨ x = r :=
      fun x => mem_union_single job.asked r x
    have hr : r ∉ job.asked := by
      simp [«job_requests::accepts_jobIn»] at hacc
      exact hacc.2
    -- Each VM's ref is a lease the job asked, so not this one.
    have hasked : ∀ w ∈ st.s.vms, (Quint.Map.get st.s.vms w).ref ∈ job.asked := fun w hw =>
      ((invS_iff _ _ _ _ _ _).mp (h0 w (by have := (hI.keys w hw).1; simp [gen_view, «by_vm::isView»]; omega))).refAsked hw
    have hrecv : «session_component::receive_jobIn» st (.SLease r) =
        stepOnWith st («host_session::request» (leasePre (input' (withVm st.s) st.chanClosed) r)
          (.LeaseReq st.s.nextId) (.Lease st.s.nextId)) := by
      unfold «session_component::receive_jobIn»
      rw [stepOn_lease, withNext_eq _ hfree]
      rfl
    obtain ⟨hn, hc, hsent, js, hposts⟩ := leasePre_spec st.s st.chanClosed r
    simp only []
    rw [hrecv]
    generalize leasePre _ r = p at hn hc hsent hposts ⊢
    rw [request_eq, hn.peerClosed]
    by_cases hpc : st.s.peerClosed = true
    · simp only [hpc, ↓reduceIte, reject_eq, stepOnWith, Quint.List.foldl, hsent, hc, hposts, hn.rejected,
        List.foldl_ite, List.foldl_append, List.foldl_map, List.foldl_ignore, List.foldl, List.nil_append,
        Bool.and_not_self, Bool.or_false]
      simp only [Bool.and_eq_true]
      refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (lease_closing hn hjob hr hasked hI hpc), ?_⟩, ?_⟩, ?_⟩
      -- Nothing sent to the host.
      all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
    · simp only [hpc, Bool.false_eq_true, ↓reduceIte, send_eq, hc]
      by_cases hcc : st.chanClosed = true
      · by_cases hsc : st.s.closed = true <;>
        simp only [hcc, hsc, ↓reduceIte, stopPeer_eq, close_eq, hn.peerClosed, hn.closed, hn.rejected, hn.pending,
          hpc, Bool.false_eq_true, stepOnWith, Quint.List.foldl, hposts, hsent, List.foldl_ite, List.foldl_append,
          List.foldl_map, List.foldl_ignore, List.foldl, Bool.or_false, Bool.not_true,
          Bool.and_false]
        all_goals
          simp only [Bool.and_eq_true]
          refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (lease_chanClosed hn hjob hr hasked hI), ?_⟩, ?_⟩, ?_⟩
          -- Nothing sent: closing a closed channel sends no end.
          all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
      · -- The lease asked of the host.
        simp only [hcc, Bool.false_eq_true, ↓reduceIte, stepOnWith, Quint.List.foldl, hposts, hsent,
          List.foldl_map, List.foldl_ignore, List.foldl, List.nil_append, Bool.and_not_self, Bool.or_false]
        have hpc' : st.s.peerClosed = false := Bool.eq_false_iff.mpr hpc
        have hcc' : st.chanClosed = false := Bool.eq_false_iff.mpr hcc
        simp only [Bool.and_eq_true]
        refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (lease_open hn hjob hr hasked hI hpc' hcc'), ?_⟩, ?_⟩, ?_⟩
        · simp [«by_vm::alpha_jobToSession»]
        all_goals
          by_cases hnv : st.s.nextId = v
          · -- About the view: it may be leased, as it was not, and the stream not ended.
            have hl : v ∉ st.leased := fun h => by have := hI.leasedV h; have := hI.lastHi; omega
            have hes : st.endSent = false := Bool.eq_false_iff.mpr (fun h => by
              have := hI.endSent h; rw [hcc'] at this; exact Bool.false_ne_true this)
            have hn0 := hI.nextIdNonneg
            subst hnv
            simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h»,
              «by_vm_session::may_toHost», «by_vm_session::send_toHost», hl, hes, show ¬st.s.nextId < 0 by omega]
          · -- About another VM: nothing to the view.
            have hvn : ¬v = st.s.nextId := fun h => hnv h.symm
            have hn0 := hI.nextIdNonneg
            simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h», hnv, hvn,
              show ¬st.s.nextId < 0 by omega]
  | SDispose r =>
    -- Disposing of a lease's VM: marked as being disposed of, and its request sent, or failed if the
    -- session is closing.
    have hrecv : «session_component::receive_jobIn» st (.SDispose r) =
        stepOnWith st («host_session::sDispose» (input st st.s) r) := by
      unfold «session_component::receive_jobIn»; rw [stepOn_eq st _ (by simp)]; rfl
    have hjob : («job_requests::receive_jobIn» job (.SDispose r)).asked = job.asked := by
      simp only [«job_requests::receive_jobIn»]; split <;> rfl
    have hI := (invS_iff st job pool process wire v).mp hinv
    simp only []
    rw [hrecv]
    unfold «host_session::sDispose»
    dsimp only
    split
    · -- Nothing to dispose of: the step changes nothing.
      obtain ⟨hst, hout⟩ := stepOnWith_quiet' st st.s _ (Quiet.rfl' (input st st.s))
      simp only [input] at hst hout
      simp only [input, hst, hout, (invS_iff _ _ _ _ _ _).mpr (hI.ofJob hjob)]
      simp [«session_component::accepts_jobIn», «by_vm::alpha_jobToSession», «by_vm::alpha_sessionToJob»,
        Quint.List.foldl, «by_vm::f_HostSession»]
    · rename_i hg
      simp only [input, «host_session::vmOf»] at hg
      -- The guard: a VM the session has, not ended, and not yet being disposed of.
      have hg' := Bool.eq_false_iff.mpr hg
      simp only [Bool.or_eq_false_iff] at hg'
      obtain ⟨⟨hneg, _⟩, hnd⟩ := hg'
      have hid0 : 0 ≤ «host_session::vmIdOf» st.s r := by have := of_decide_eq_false hneg; omega
      have hid : «host_session::vmIdOf» st.s r ∈ st.s.vms := by
        rcases vmIdOf_mem st.s r with h | h
        · omega
        · exact mem_vmIds h
      -- The invariant at the disposed VM too, from the hypothesis of every view.
      have hIi : InvP st job («host_session::vmIdOf» st.s r) :=
        (invS_iff _ _ _ _ _ _).mp (h0 _ (by simp [gen_view, «by_vm::isView»]; omega))
      simp only [request_eq]
      by_cases hpc : st.s.peerClosed = true
      · -- The session is closing: the request fails at once, `settle` posted with the first.
        simp only [input, hpc, ↓reduceIte, reject_eq, «host_session::updVm», stepOnWith, Quint.List.foldl,
          List.foldl_ite, List.foldl, List.nil_append, Bool.and_not_self, Bool.or_false]
        simp only [Bool.and_eq_true]
        refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (dispose_closing hjob hI hid hpc), ?_⟩, ?_⟩, ?_⟩
        -- Nothing sent to the host, and nothing of the job's request to the view.
        all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
      · simp only [input, hpc, Bool.false_eq_true, ↓reduceIte, «host_session::updVm», send_eq]
        by_cases hcc : st.chanClosed = true
        · -- The channel closed: sending fails, every request waiting fails, and the session closes.
          by_cases hsc : st.s.closed = true <;>
          simp only [hcc, hsc, ↓reduceIte, stopPeer_eq, close_eq, Bool.false_eq_true, stepOnWith, Quint.List.foldl,
            List.foldl_ite, List.foldl, List.nil_append, Bool.or_false, Bool.not_true,
            Bool.and_false]
          all_goals
            simp only [Bool.and_eq_true]
            refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (dispose_chanClosed hjob hI hid), ?_⟩, ?_⟩, ?_⟩
            -- Nothing sent: closing a closed channel sends no end.
            all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
        · -- The request sent.
          simp only [hcc, Bool.false_eq_true, ↓reduceIte, stepOnWith, Quint.List.foldl, List.foldl,
            List.nil_append, Bool.and_not_self, Bool.or_false]
          have hcc' : st.chanClosed = false := Bool.eq_false_iff.mpr hcc
          simp only [Bool.and_eq_true]
          refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (dispose_open hjob hI hIi hid hcc'), ?_⟩, ?_⟩, ?_⟩
          · simp [«by_vm::alpha_jobToSession»]
          all_goals
            by_cases hiv : «host_session::vmIdOf» st.s r = v
            · -- About the view: it may be disposed of, as it is leased, not yet disposed of, and the
              -- stream not ended.
              have hl : v ∈ st.leased := hiv ▸ leased_of_open hIi hid hcc'
              have hnd' : v ∉ st.disposed := fun h => by
                have := hI.disposing h; rw [← hiv] at this; rw [hnd] at this; exact Bool.false_ne_true this
              have hes : st.endSent = false := Bool.eq_false_iff.mpr (fun h => by
                have := hI.endSent h; rw [hcc'] at this; exact Bool.false_ne_true this)
              subst hiv
              simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h»,
                «by_vm_session::may_toHost», «by_vm_session::send_toHost», hl, hnd', hes,
                show ¬«host_session::vmIdOf» st.s r < 0 by omega]
            · -- About another VM: nothing to the view.
              have hvi : ¬v = «host_session::vmIdOf» st.s r := fun h => hiv h.symm
              simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h», hiv, hvi,
                show ¬«host_session::vmIdOf» st.s r < 0 by omega]
  | _ => simp [«job_requests::accepts_jobIn»] at hacc

/-! ## The session's start, and the host's end -/

theorem R_init_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    R_init x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro _ _ _ _ _ _ _ _ _ v _
  unfold R_init
  simp only [Bool.and_eq_true]
  refine ⟨by simp [«by_vm::f_HostSession», «session_component::init»], (invS_iff _ _ _ _ _ _).mpr ?_⟩
  -- Nothing leased, asked, or waiting; the channel open.
  exact {
    lastLo := Int.le_refl _
    lastHi := show (-1 : Int) < 0 by decide
    lastMem := .inl rfl
    leasedV := fun h => by simp [«session_component::init»] at h
    disposedV := fun h => by simp [«session_component::init»] at h
    nextIdNonneg := Int.le_refl _
    has := by simp [«session_component::init»]
    keys := fun _ h => by simp [«session_component::init»] at h
    leasedRange := fun _ h => by simp [«session_component::init»] at h
    disposedLeased := fun _ h => by simp [«session_component::init»] at h
    refAsked := fun h => by simp [«session_component::init»] at h
    refUnique := fun h => by simp [«session_component::init»] at h
    askedHas := fun _ h => by simp [«job_requests::init»] at h
    disposing := fun h => by simp [«session_component::init»] at h
    unleased := fun h => by simp [«session_component::init»] at h
    closed := fun h => absurd h Bool.false_ne_true
    peerClosed := fun h => absurd h Bool.false_ne_true
    endSent := fun h => absurd h Bool.false_ne_true
    ended := fun h => absurd h Bool.false_ne_true
    pendingEmpty := fun h => absurd h Bool.false_ne_true
    pendingOk := fun _ h => absurd h List.not_mem_nil
    rejectedOk := fun _ h => absurd h List.not_mem_nil
    own := .inl ⟨rfl, rfl⟩ }

theorem R_pool_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_pool_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_pool x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ m _ _ v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  unfold R_pool
  rw [Quint.implies_eq_true]
  intro _
  -- The pool stops the host.
  have hrecv : «session_component::receive_pool» st m = stepOnWith st («host_session::end» (input st st.s) .Stopped) := by
    unfold «session_component::receive_pool»; rw [stepOn_eq st _ (by simp)]; rfl
  obtain ⟨hinv', hl, hd, he, hout, -⟩ := end_step st .Stopped (job' := job) pool process wire v rfl hinv
  simp only []
  rw [hrecv]
  generalize stepOnWith st _ = res at hinv' hl hd he hout ⊢
  simp only [Bool.and_eq_true]
  refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _).trans hinv', ?_⟩, ?_⟩, ?_⟩
  all_goals
    cases hc : st.chanClosed
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, endSent_of_open hinv hc, «by_vm::alpha_pool», «by_vm::f_HostSession»,
        «by_vm::alpha_c2h», «by_vm_session::may_toHost», «by_vm_session::send_toHost»]
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, «by_vm::alpha_pool», «by_vm::f_HostSession»]

theorem R_process_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_process_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_process x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ _ m _ v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  unfold R_process
  rw [Quint.implies_eq_true]
  intro _
  -- The host's process exited, or was killed or stopped: the host ends, lost or stopped.
  have hrecv : ∃ e, «session_component::receive_process» st m = stepOnWith st («host_session::end» (input st st.s) e) := by
    unfold «session_component::receive_process»
    cases m
    all_goals
      rw [stepOn_eq st _ (by simp)]
      exact ⟨_, rfl⟩
  obtain ⟨e, hrecv⟩ := hrecv
  obtain ⟨hinv', hl, hd, he, hout, -⟩ := end_step st e (job' := job) pool process wire v rfl hinv
  simp only []
  rw [hrecv]
  generalize stepOnWith st _ = res at hinv' hl hd he hout ⊢
  simp only [Bool.and_eq_true]
  refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _).trans hinv', ?_⟩, ?_⟩, ?_⟩
  all_goals
    cases hc : st.chanClosed
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, endSent_of_open hinv hc, «by_vm::alpha_exit», «by_vm::f_HostSession»,
        «by_vm::alpha_c2h», «by_vm_session::may_toHost», «by_vm_session::send_toHost»]
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, «by_vm::alpha_exit», «by_vm::f_HostSession»]

/-! ## What the host sends -/

theorem R_wire_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_wire_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_wire x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ _ _ m v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  have hI := (invS_iff _ _ _ _ _ _).mp hinv
  unfold R_wire
  rw [Quint.implies_eq_true]
  intro _
  simp only []
  unfold «session_component::receive_wire»
  by_cases hcc : st.chanClosed = true
  · -- Once the channel closed, frames are dropped unread.
    rw [ite_eq_left hcc]
    simp only [Bool.and_eq_true]
    refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _).trans hinv, ?_⟩, ?_⟩, ?_⟩
    all_goals simp [Quint.List.foldl, «by_vm_session::receive_wire», «by_vm_session::unchanged»]
  have hcc' : st.chanClosed = false := Bool.eq_false_iff.mpr hcc
  have hes := endSent_of_open hinv hcc'
  -- An open channel's session is neither closed nor closing.
  have hsc : st.s.closed = false := Bool.eq_false_iff.mpr fun h => hcc (hI.closed h)
  have hpc : st.s.peerClosed = false := Bool.eq_false_iff.mpr fun h => hcc (hI.peerClosed h)
  rw [ite_eq_right hcc]
  cases m with
  | FromHostEnd =>
    -- The end of the host's stream closes the channel.
    simp only [Bool.and_eq_true]
    refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr hI.chanClose, ?_⟩, ?_⟩, ?_⟩
    all_goals simp [Quint.List.foldl, «by_vm_session::receive_wire», «by_vm_session::unchanged»,
      «by_vm::f_HostSession»]
  | FromHostMsg h =>
    dsimp only
    split
    · -- One over the bound kills the host: it ends, lost.
      have hrecv : «session_component::stepOn» st .SKill = stepOnWith st («host_session::end» (input st st.s) .Lost) := by
        rw [stepOn_eq st _ (by simp)]; rfl
      obtain ⟨hinv', hl, hd, he, hout, hchan⟩ := end_step st .Lost (job' := job) pool process wire v rfl hinv
      rw [hrecv]
      generalize stepOnWith st _ = res at hinv' hl hd he hout hchan ⊢
      rw [with_chanClosed _ hchan]
      simp only [Bool.and_eq_true]
      refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _).trans hinv', ?_⟩, ?_⟩, ?_⟩
      all_goals simp [Quint.List.foldl, hout, hl, hd, he, hcc', hes, «by_vm_session::receive_wire»,
        «by_vm_session::unchanged», «by_vm::f_HostSession», «by_vm::alpha_c2h», «by_vm_session::may_toHost»,
        «by_vm_session::send_toHost»]
    · -- A message the session reads.
      have hrecv : «session_component::stepOn» st (.SReceived h) =
          stepOnWith st («host_session::sReceived» (input st st.s) h) := by
        rw [stepOn_eq st _ (by simp)]; rfl
      rw [hrecv]
      rcases sReceived_cases (input st st.s) h hI.pendingOk with ha | ⟨y, hq, hb⟩
      · -- It answers requests, and sends nothing.
        obtain ⟨hst, hout⟩ := stepOnWith_answer st st.s _ ha
        rw [hst, hout]
        simp only [Bool.and_eq_true]
        refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (hI.sub ha.sub), ?_⟩, ?_⟩, ?_⟩
        all_goals simp [Quint.List.foldl, «by_vm_session::receive_wire», «by_vm_session::unchanged»,
          «by_vm::f_HostSession»]
      · -- A breach: the host is lost, the channel closes with its end sent, and every request waiting
        -- fails.
        rw [hb]
        have hys : Skel y.s st.s := hq.skel
        obtain ⟨js, hbs, hbcl, -, hbp, hbrj, hbc, hbsent, hbposts⟩ :=
          breach_spec y (hys.closed.trans hsc) (hys.peerClosed.trans hpc)
        obtain ⟨js0, hyp⟩ := hq.posts
        obtain ⟨hst, hout⟩ := stepOnWith_unsent st _ (hbsent.trans hq.sent)
        have hown := stepOnWith_own st («host_session::breach» y) (js0 ++ js)
          (if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else []) (by
            rw [hbposts, hyp, hys.rejected, hys.pending]
            split <;> simp [input])
        rw [hst, hown, hout, hbc]
        have hshut := hI.shut («host_session::breach» y).s
          (st.own ++ if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else [])
          (st.endSent || (true && !st.chanClosed))
          (fun k => (hbs.keys k).trans (hys.keys k)) (fun k => (hbs.ref k).trans (hys.ref k))
          (fun k => (hbs.disposing k).trans (hys.disposing k)) (hbs.nextId.trans hys.nextId) hbcl hbp
          (fun x hx => by rw [hbrj, hys.rejected, hys.pending] at hx; exact List.mem_append.mp hx)
          (by rw [hbrj, hys.rejected, hys.pending]; exact own_shut hI)
        simp only [Bool.and_eq_true]
        refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr hshut, ?_⟩, ?_⟩, ?_⟩
        all_goals simp [Quint.List.foldl, hcc', hes, «by_vm_session::receive_wire», «by_vm_session::unchanged»,
          «by_vm::f_HostSession», «by_vm::alpha_c2h», «by_vm_session::may_toHost», «by_vm_session::send_toHost»]

/-! ## Its own steps -/

theorem R_steps_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_steps_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_steps x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ _ _ _ v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  have hI := (invS_iff _ _ _ _ _ _).mp hinv
  unfold R_steps
  rw [Quint.Set.forall_eq_true]
  intro p _
  rw [Quint.implies_eq_true]
  intro hcan
  simp only []
  cases p with
  | ReadOwn =>
    -- What it posted to itself is `settle`, as a request failed.
    have hown : st.own = [SMsg.SSettle] := by
      rcases hI.own with ⟨ho, _⟩ | ⟨ho, _⟩
      · simp [«session_component::can», ho] at hcan
      · exact ho
    have hstep : «session_component::step» st .ReadOwn =
        stepOnWith { st with own := [] } («host_session::sSettle» (input { st with own := [] } st.s)) := by
      unfold «session_component::step»
      rw [hown]
      exact stepOn_eq { st with own := [] } .SSettle (by simp)
    rw [hstep]
    have hq := quiet_sSettle (input { st with own := [] } st.s) hI.rejectedOk
    obtain ⟨hst, hout⟩ := stepOnWith_quiet' { st with own := [] } { st.s with rejected := [] } _ hq
    rw [hst, hout]
    simp only [Bool.and_eq_true]
    refine ⟨⟨⟨(invS_iff _ _ _ _ _ _).mpr (hI.settle hq.skel), ?_⟩, ?_⟩, ?_⟩
    all_goals simp [Quint.List.foldl, «by_vm::f_HostSession»]
  | RunEnded =>
    -- The channel's close handlers: the session shuts, and nothing is sent on the closed channel.
    have hcan' : st.chanClosed = true ∧ st.s.ended = false := by
      simpa [«session_component::can»] using hcan
    have hstep : «session_component::step» st .RunEnded = stepOnWith st («host_session::sEnded» (input st st.s)) := by
      unfold «session_component::step»
      exact stepOn_eq st .SEnded (by simp)
    rw [hstep]
    obtain ⟨y0, heq, hsk0, hcl0, hch0, hse0, hpo0⟩ := sEnded_eq (input st st.s) hcan'.2
    have hr0 : y0.s.rejected = st.s.rejected := hsk0.rejected
    have hp0 : y0.s.pending = st.s.pending := hsk0.pending
    have hpe0 : y0.s.peerClosed = true → y0.s.pending = [] := fun h =>
      hp0.trans (hI.pendingEmpty (hsk0.peerClosed.symm.trans h))
    obtain ⟨js, hsk, hp, hrj, hc, hse, hpo⟩ := shut_spec y0 _ _ hpe0
    rw [heq]
    obtain ⟨hst, hout⟩ := stepOnWith_unsent st _ (hse.trans hse0)
    have hown := stepOnWith_own st _ js (if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else []) (by
      rw [hpo, hpo0, hr0, hp0]
      split <;> simp [input])
    rw [hst, hown, hout, hc, hch0]
    have hshut := hI.shut («host_session::stopPeer» («host_session::reportLost» (Quint.Set.fold
        («host_session::vmIds» y0.s) y0 (fun y id => «host_session::markExited» y id («host_session::closedExit» y0.s)
          true)))).s (st.own ++ if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else [])
      (st.endSent || (true && !st.chanClosed))
      (fun k => (hsk.keys k).trans (hsk0.keys k)) (fun k => (hsk.ref k).trans (hsk0.ref k))
      (fun k => (hsk.disposing k).trans (hsk0.disposing k)) (hsk.nextId.trans hsk0.nextId) (hsk.closed.trans hcl0) hp
      (fun x hx => by rw [hrj, hr0, hp0] at hx; exact List.mem_append.mp hx)
      (by rw [hrj, hr0, hp0]; exact own_shut hI)
    simp only [Bool.and_eq_true]
    refine ⟨⟨⟨(invS_iff _ _ _ _ _ _).mpr hshut, ?_⟩, ?_⟩, ?_⟩
    all_goals simp [Quint.List.foldl, hcan'.1, «by_vm::f_HostSession»]
