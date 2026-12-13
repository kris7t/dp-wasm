/-! `HostSession` refines its contract on the channel in the `by_vm` abstraction: the proofs, written out.
The view of VM `v` sees what the session asked the host about `v`, and whether it ended its stream. The
invariant ties that to the session: a VM leased is one it numbered; one disposed of was leased, and is
being disposed of; while the channel is open, the session is not closing, and has VM `v`, or waits for a
reply about it, only if it leased it; and all it posts to itself is `settle`. A step that closes the
channel needs only that what was disposed of stays so (`InvP.closed`); one that keeps it open, that no VM
appears unasked (`InvP.sub`, `InvP.settle`), or that the one it asks about is leased or being disposed of
(`lease_open`, `dispose_open`). -/

local notation "invS" => «by_vm::inv_HostSession»
local notation "fS" => «by_vm::f_HostSession»

-- Read through the lemmas below, not unfolded.
attribute [-simp] «by_vm::inv_HostSession» «by_vm::f_HostSession» «job_requests::receive_jobIn»

/-! ## The invariant, fact by fact -/

theorem true_ne_false' : true ≠ false := by decide

/-- `inv_HostSession` at view `v`, as named facts. -/
structure InvP (st : SessionState) (v : Int) : Prop where
  nextIdNonneg : 0 ≤ st.s.nextId
  leased : v ∈ st.leased → 0 ≤ v ∧ v < st.s.nextId
  disposed : v ∈ st.disposed → v ∈ st.leased ∧ v ∈ st.s.vms ∧ (Quint.Map.get st.s.vms v).disposing = true
  endSent : st.endSent = true → st.chanClosed = true
  isOpen : st.chanClosed = false → st.s.closed = false ∧ st.s.peerClosed = false ∧ st.s.rejected = []
  openLeased : st.chanClosed = false → v ∈ st.s.vms ∨ Waits st.s v → v ∈ st.leased
  own : ∀ m ∈ st.own, m = .SSettle

/-- A fold with `||` from `false` is `any`. -/
theorem foldl_or {α : Type} (p : α → Bool) (l : List α) : ∀ b,
    Quint.List.foldl l b (fun b x => b || p x) = (b || l.any p) := by
  induction l with
  | nil => intro b; simp [Quint.List.foldl]
  | cons y l ih => intro b; simp only [Quint.List.foldl, List.foldl] at ih ⊢; rw [ih]; simp [Bool.or_assoc]

/-- A fold with `&&` from `true` is `all`. -/
theorem foldl_and {α : Type} (p : α → Bool) (l : List α) : ∀ b,
    Quint.List.foldl l b (fun b x => b && p x) = (b && l.all p) := by
  induction l with
  | nil => intro b; simp [Quint.List.foldl]
  | cons y l ih => intro b; simp only [Quint.List.foldl, List.foldl] at ih ⊢; rw [ih]; simp [Bool.and_assoc]

theorem reqVm_eq (req : Req) : «by_vm::reqVm» req = reqId req := by cases req <;> rfl

theorem invS_iff (st : SessionState) (job : JobRequestsState) (pool : ByVmPoolEventsState)
    (process : HostShared) (wire : ByVmHostFramesState) (v : Int) :
    invS st job pool process wire v = true ↔ InvP st v := by
  unfold «by_vm::inv_HostSession» «by_vm::waits»
  simp only [Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true', Quint.Set.mem_eq_decide, Quint.Map.mem_keys,
    Bool.or_eq_true, decide_eq_false_iff_not, Bool.not_eq_false', Bool.and_eq_false_iff, Bool.or_eq_false_iff,
    foldl_or, foldl_and, Bool.false_or, Bool.true_and, List.any_eq_false, List.all_eq_true, reqVm_eq]
  constructor
  · rintro ⟨⟨⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩, h6⟩, h7⟩
    exact {
      nextIdNonneg := h1
      leased := fun h => h2.resolve_left (not_not_intro h)
      disposed := fun h => let ⟨⟨a, b⟩, c⟩ := h3.resolve_left (not_not_intro h); ⟨a, b, c⟩
      endSent := fun h => h4.resolve_left (by rw [h]; exact true_ne_false')
      isOpen := fun h => let ⟨⟨a, b⟩, c⟩ := h5.resolve_left (by rw [h]; exact Bool.false_ne_true); ⟨a, b, c⟩
      openLeased := fun h hw => h6.resolve_left fun h' => h'.elim (fun e => by rw [h] at e; exact Bool.false_ne_true e)
        (fun ⟨hn, hp⟩ => hw.elim hn (fun ⟨r, hr, he⟩ => hp r hr he))
      own := h7 }
  · intro h
    refine ⟨⟨⟨⟨⟨⟨h.nextIdNonneg, ?_⟩, ?_⟩, ?_⟩, ?_⟩, ?_⟩, h.own⟩
    · by_cases hl : v ∈ st.leased
      · exact .inr (h.leased hl)
      · exact .inl hl
    · by_cases hd : v ∈ st.disposed
      · obtain ⟨a, b, c⟩ := h.disposed hd; exact .inr ⟨⟨a, b⟩, c⟩
      · exact .inl hd
    · cases he : st.endSent
      · exact .inl rfl
      · exact .inr (h.endSent he)
    · cases hc : st.chanClosed
      · obtain ⟨a, b, c⟩ := h.isOpen hc; exact .inr ⟨⟨a, b⟩, c⟩
      · exact .inl rfl
    · cases hc : st.chanClosed
      · by_cases hw : v ∈ st.s.vms ∨ Waits st.s v
        · exact .inr (h.openLeased hc hw)
        · exact .inl (.inr ⟨fun hv => hw (.inl hv), fun r hr he => hw (.inr ⟨r, hr, he⟩)⟩)
      · exact .inl (.inl rfl)

/-- The invariant reads nothing of the job, the pool, the host's process, or its frames. -/
theorem invS_env (st : SessionState) (job job' : JobRequestsState) (pool pool' : ByVmPoolEventsState)
    (process process' : HostShared) (wire wire' : ByVmHostFramesState) (v : Int) :
    invS st job pool process wire v = invS st job' pool' process' wire' v := by
  rw [Bool.eq_iff_iff, invS_iff, invS_iff]

/-- A session that is closing has closed its channel. -/
theorem InvP.chanOfPeer {st : SessionState} {v : Int} (hv : InvP st v) (h : st.s.peerClosed = true) :
    st.chanClosed = true :=
  (Bool.eq_false_or_eq_true _).resolve_right fun hc => by rw [(hv.isOpen hc).2.1] at h; exact Bool.false_ne_true h

theorem InvP.endSentOpen {st : SessionState} {v : Int} (hv : InvP st v) (hc : st.chanClosed = false) :
    st.endSent = false :=
  Bool.eq_false_iff.mpr fun he => by rw [hv.endSent he] at hc; exact true_ne_false' hc

/-- Posting `settle` to itself, maybe. -/
theorem InvP.ownSettle {st : SessionState} {v : Int} (hv : InvP st v) {o : List SMsg} (ho : ∀ m ∈ o, m = .SSettle) :
    ∀ m ∈ st.own ++ o, m = .SSettle :=
  fun m hm => (List.mem_append.mp hm).elim (hv.own m) (ho m)

theorem settle_only (c : Prop) [Decidable c] : ∀ m ∈ (if c then [SMsg.SSettle] else []), m = .SSettle := by
  intro m hm
  split at hm
  · exact List.mem_singleton.mp hm
  · exact absurd hm List.not_mem_nil

theorem InvP.ownSettle' {st : SessionState} {v : Int} (hv : InvP st v) (c : Prop) [Decidable c] :
    ∀ m ∈ (if c then st.own ++ [SMsg.SSettle] else st.own), m = .SSettle := by
  intro m hm
  split at hm
  · exact hv.ownSettle (fun _ h => List.mem_singleton.mp h) m hm
  · exact hv.own m hm

/-! ## How steps keep it -/

/-- A step that closes the channel, or keeps it closed: the invariant holds if what was disposed of
stays so, and no id is taken back. -/
theorem InvP.closed {st st' : SessionState} {v : Int} (hv : InvP st v) (hc : st'.chanClosed = true)
    (hn : st.s.nextId ≤ st'.s.nextId) (hl : st'.leased = st.leased) (hd : st'.disposed = st.disposed)
    (hk : v ∈ st.disposed → v ∈ st'.s.vms ∧ (Quint.Map.get st'.s.vms v).disposing = true)
    (ho : ∀ m ∈ st'.own, m = .SSettle) : InvP st' v where
  nextIdNonneg := Int.le_trans hv.nextIdNonneg hn
  leased := fun h => by
    rw [hl] at h
    obtain ⟨a, b⟩ := hv.leased h
    exact ⟨a, Int.lt_of_lt_of_le b hn⟩
  disposed := fun h => by
    rw [hd] at h
    obtain ⟨a, -, -⟩ := hv.disposed h
    rw [hl]
    exact ⟨a, hk h⟩
  endSent := fun _ => hc
  isOpen := fun h => absurd (hc.symm.trans h) true_ne_false'
  openLeased := fun h => absurd (hc.symm.trans h) true_ne_false'
  own := ho

/-- A step that answers requests: a VM may appear only if a request about it waited. -/
theorem InvP.sub {st st' : SessionState} {v : Int} (hv : InvP st v) (hs : Sub st'.s st.s)
    (hc : st'.chanClosed = st.chanClosed) (hl : st'.leased = st.leased) (hd : st'.disposed = st.disposed)
    (he : st'.endSent = st.endSent) (ho : st'.own = st.own) : InvP st' v where
  nextIdNonneg := by rw [hs.nextId]; exact hv.nextIdNonneg
  leased := fun h => by rw [hs.nextId]; rw [hl] at h; exact hv.leased h
  disposed := fun h => by
    rw [hd] at h
    obtain ⟨a, b, c⟩ := hv.disposed h
    rw [hl]
    exact ⟨a, hs.keysOld v b, (hs.disposing v).trans c⟩
  endSent := fun h => by rw [he] at h; rw [hc]; exact hv.endSent h
  isOpen := fun h => by
    rw [hc] at h
    obtain ⟨a, b, c⟩ := hv.isOpen h
    exact ⟨hs.closed.trans a, hs.peerClosed.trans b, hs.rejected.trans c⟩
  openLeased := fun h hw => by
    rw [hc] at h; rw [hl]
    exact hv.openLeased h (hw.elim (hs.keysNew v) (fun ⟨r, hr, he⟩ => .inr ⟨r, hs.pending r hr, he⟩))
  own := by rw [ho]; exact hv.own

/-- `settle` read: the failed requests' handlers ran, on the VMs they are about; while the channel is
open, none failed. -/
theorem InvP.settle {st st' : SessionState} {v : Int} (hv : InvP st v)
    (hg : Grows st'.s { st.s with rejected := [] } st.s.rejected) (hc : st'.chanClosed = st.chanClosed)
    (hl : st'.leased = st.leased) (hd : st'.disposed = st.disposed) (he : st'.endSent = st.endSent)
    (ho : ∀ m ∈ st'.own, m ∈ st.own) : InvP st' v where
  nextIdNonneg := by rw [hg.nextId]; exact hv.nextIdNonneg
  leased := fun h => by rw [hg.nextId]; rw [hl] at h; exact hv.leased h
  disposed := fun h => by
    rw [hd] at h
    obtain ⟨a, b, c⟩ := hv.disposed h
    rw [hl]
    exact ⟨a, hg.keysOld v b, (hg.disposing v).trans c⟩
  endSent := fun h => by rw [he] at h; rw [hc]; exact hv.endSent h
  isOpen := fun h => by
    rw [hc] at h
    obtain ⟨a, b, _⟩ := hv.isOpen h
    exact ⟨hg.closed.trans a, hg.peerClosed.trans b, hg.rejected⟩
  openLeased := fun h hw => by
    rw [hc] at h; rw [hl]
    have hr := (hv.isOpen h).2.2
    apply hv.openLeased h
    rcases hw with hk | ⟨r, hr', he⟩
    · rcases hg.keysNew v hk with hk | ⟨q, hq, _⟩
      · exact .inl hk
      · rw [hr] at hq; exact absurd hq List.not_mem_nil
    · rw [hg.pending] at hr'
      exact .inr ⟨r, hr', he⟩
  own := fun m hm => hv.own m (ho m hm)

theorem mem_union_single (s : Std.ExtTreeSet Int compare) (i k : Int) :
    k ∈ Quint.Set.union s (Quint.Set.ofList [i]) ↔ k ∈ s ∨ k = i := by
  simp

/-! ## Leasing a VM -/

section Lease

variable {st : SessionState} {a : Session} {v : Int}

/-- A VM disposed of was leased, so it is not the next to be made. -/
theorem InvP.ne_next (hv : InvP st v) (h : v ∈ st.disposed) : v ≠ st.s.nextId :=
  fun e => by have := (hv.leased (hv.disposed h).1).2; omega

/-- The lease failed at once, the session closing or its channel closed: VM `nextId` made, nothing sent. -/
theorem lease_shut (hn : NewVm a st.s) (hv : InvP st v) {st' : SessionState} (hc : st'.chanClosed = true)
    (hvms : st'.s.vms = a.vms) (hnid : st'.s.nextId = a.nextId) (hl : st'.leased = st.leased)
    (hd : st'.disposed = st.disposed) (ho : ∀ m ∈ st'.own, m = .SSettle) : InvP st' v :=
  hv.closed hc (by rw [hnid, hn.nextId]; omega) hl hd (fun h => by
    obtain ⟨-, hk, hdi⟩ := hv.disposed h
    rw [hvms]
    exact ⟨(hn.keys v).mpr (.inl hk), (hn.disposing v (hv.ne_next h)).trans hdi⟩) ho

/-- The lease asked of the host: VM `nextId` is leased, and its request waits. -/
theorem lease_open (hn : NewVm a st.s) (hv : InvP st v) (hcc : st.chanClosed = false) :
    InvP { st with s := { a with pending := a.pending ++ [.LeaseReq st.s.nextId] }, chanClosed := false,
                   leased := Quint.Set.union st.leased (Quint.Set.ofList [st.s.nextId]) } v where
  nextIdNonneg := show 0 ≤ a.nextId by rw [hn.nextId]; have := hv.nextIdNonneg; omega
  leased := fun h => show 0 ≤ v ∧ v < a.nextId by
    rw [hn.nextId]
    rcases (mem_union_single _ _ _).mp h with h | h
    · have := hv.leased h; omega
    · have := hv.nextIdNonneg; omega
  disposed := fun h => by
    obtain ⟨hl, hk, hdi⟩ := hv.disposed h
    exact ⟨(mem_union_single _ _ _).mpr (.inl hl), (hn.keys v).mpr (.inl hk),
      (hn.disposing v (hv.ne_next h)).trans hdi⟩
  endSent := fun h => hcc ▸ hv.endSent h
  isOpen := fun _ => by
    obtain ⟨a1, b1, c1⟩ := hv.isOpen hcc
    exact ⟨hn.closed.trans a1, hn.peerClosed.trans b1, hn.rejected.trans c1⟩
  openLeased := fun _ hw => by
    apply (mem_union_single _ _ _).mpr
    rcases hw with hk | ⟨r, hr, he⟩
    · rcases (hn.keys v).mp hk with hk | e
      · exact .inl (hv.openLeased hcc (.inl hk))
      · exact .inr e
    · rcases List.mem_append.mp hr with hr | hr
      · exact .inl (hv.openLeased hcc (.inr ⟨r, hn.pending ▸ hr, he⟩))
      · rw [List.mem_singleton.mp hr] at he; exact .inr he.symm
  own := hv.own

end Lease

/-! ## Disposing of a lease's VM -/

/-- Marking a VM as being disposed of. -/
def markDisposing (x : SVm) : SVm := { x with disposing := true }

theorem disposing_markDisposing (m : Std.ExtTreeMap Int SVm compare) (i k : Int) :
    (Quint.Map.get (Quint.Map.setBy m i markDisposing) k).disposing =
      (if i = k then true else (Quint.Map.get m k).disposing) := by
  rw [Quint.Map.get_setBy]; split <;> rfl

/-- Marking VM `i` keeps every VM disposed of so. -/
theorem disposing_kept {m : Std.ExtTreeMap Int SVm compare} {i v : Int} (hk : v ∈ m)
    (hdi : (Quint.Map.get m v).disposing = true) :
    v ∈ Quint.Map.setBy m i markDisposing ∧
      (Quint.Map.get (Quint.Map.setBy m i markDisposing) v).disposing = true := by
  refine ⟨(Quint.Map.mem_setBy _ _ _ _).mpr (.inr hk), ?_⟩
  rw [disposing_markDisposing]
  split
  · rfl
  · exact hdi

/-- The disposal failed at once, the session closing or its channel closed: VM `i` marked, nothing sent. -/
theorem dispose_shut {st st' : SessionState} {v i : Int} (hv : InvP st v) (hc : st'.chanClosed = true)
    (hvms : st'.s.vms = Quint.Map.setBy st.s.vms i markDisposing) (hnid : st'.s.nextId = st.s.nextId)
    (hl : st'.leased = st.leased) (hd : st'.disposed = st.disposed) (ho : ∀ m ∈ st'.own, m = .SSettle) :
    InvP st' v :=
  hv.closed hc (by rw [hnid]; exact Int.le_refl _) hl hd (fun h => by
    obtain ⟨-, hk, hdi⟩ := hv.disposed h
    rw [hvms]
    exact disposing_kept hk hdi) ho

/-- The disposal of VM `i` asked of the host: it is being disposed of, and its request waits. -/
theorem dispose_open {st : SessionState} {v i : Int} (hv : InvP st v) (hid : i ∈ st.s.vms)
    (hcc : st.chanClosed = false) :
    InvP { st with s := { st.s with vms := Quint.Map.setBy st.s.vms i markDisposing, peerClosed := false,
                                    pending := st.s.pending ++ [.DisposeReq i] },
                   chanClosed := false,
                   disposed := Quint.Set.union st.disposed (Quint.Set.ofList [i]) } v where
  nextIdNonneg := hv.nextIdNonneg
  leased := hv.leased
  disposed := fun h => by
    rcases (mem_union_single _ _ _).mp h with h | e
    · obtain ⟨hl, hk, hdi⟩ := hv.disposed h
      exact ⟨hl, disposing_kept hk hdi⟩
    · subst e
      refine ⟨hv.openLeased hcc (.inl hid), (Quint.Map.mem_setBy _ _ _ _).mpr (.inl rfl), ?_⟩
      show (Quint.Map.get (Quint.Map.setBy st.s.vms v markDisposing) v).disposing = true
      rw [disposing_markDisposing, ite_eq_left rfl]
  endSent := fun h => hcc ▸ hv.endSent h
  isOpen := fun _ => let ⟨a1, _, c1⟩ := hv.isOpen hcc; ⟨a1, rfl, c1⟩
  openLeased := fun _ hw => by
    rcases hw with hk | ⟨r, hr, he⟩
    · exact hv.openLeased hcc (.inl (((Quint.Map.mem_setBy _ _ _ _).mp hk).elim (fun e => e ▸ hid) id))
    · rcases List.mem_append.mp hr with hr | hr
      · exact hv.openLeased hcc (.inr ⟨r, hr, he⟩)
      · rw [List.mem_singleton.mp hr] at he; exact hv.openLeased hcc (.inl (he ▸ hid))
  own := hv.own

/-! ## Ending the host -/

/-- Ending the host: the invariant holds after, the end of the stream is sent if the channel was open,
and nothing else the view sees changes. -/
theorem end_step (st : SessionState) (e : Ending) {job job' : JobRequestsState} (pool : ByVmPoolEventsState)
    (process : HostShared) (wire : ByVmHostFramesState) (v : Int) (hinv : invS st job pool process wire v = true) :
    invS (stepOnWith st («host_session::end» (input st st.s) e)).s job' pool process wire v = true ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.leased = st.leased ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.disposed = st.disposed ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.endSent = (st.endSent || !st.chanClosed) ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).out.toHost =
        (if st.chanClosed = true then [] else [ToHostFrame.ToHostEnd]) ∧
      (stepOnWith st («host_session::end» (input st st.s) e)).s.chanClosed = true := by
  have hI := (invS_iff _ _ _ _ _ _).mp hinv
  obtain ⟨hst, hout⟩ := stepOnWith_silent st st.s _ (silent_end (input st st.s) e)
  obtain ⟨hsk, -, hch⟩ := end_s (input st st.s) e
  have hchan : («host_session::end» (input st st.s) e).chanClosed = true := by
    rw [hch]
    show (st.chanClosed || !st.s.closed) = true
    -- An open channel's session is not closed.
    cases hc : st.chanClosed
    · rw [(hI.isOpen hc).1]; rfl
    · rfl
  have hclosing : ((«host_session::end» (input st st.s) e).chanClosed && !st.chanClosed) = !st.chanClosed := by
    rw [hchan]; rfl
  rw [hst, hout, hclosing]
  refine ⟨(invS_iff _ _ _ _ _ _).mpr (hI.closed hchan (Int.le_of_eq hsk.nextId.symm) rfl rfl
    (fun h => let ⟨_, hk, hdi⟩ := hI.disposed h; ⟨(hsk.keys v).mpr hk, (hsk.disposing v).trans hdi⟩) hI.own),
    rfl, rfl, rfl, ?_, hchan⟩
  cases st.chanClosed <;> rfl

/-! ## What the job asks -/

set_option maxHeartbeats 2000000 in
theorem R_jobIn_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_jobIn_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_jobIn x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire m m2 m3 m4 v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  have hI := (invS_iff st job pool process wire v).mp hinv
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
    simp only []
    rw [hrecv]
    generalize stepOnWith st («host_session::sGiveUp» (input st st.s) r) = res at hout ⊢
    simp only [Bool.and_eq_true]
    refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (hI.sub hq.skel.sub rfl rfl rfl rfl rfl), ?_⟩, ?_⟩, ?_⟩
    all_goals simp [hout, Quint.List.foldl, «by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
  | SStop =>
    -- Stopping the host closes the channel, and the stream's end is sent if it was open.
    have hrecv : «session_component::receive_jobIn» st .SStop =
        stepOnWith st («host_session::end» (input st st.s) .Stopped) := by
      unfold «session_component::receive_jobIn»; rw [stepOn_eq st _ (by simp)]; rfl
    obtain ⟨hinv', hl, hd, he, hout, -⟩ :=
      end_step st .Stopped (job' := «job_requests::receive_jobIn» job .SStop) pool process wire v hinv
    simp only []
    rw [hrecv]
    generalize stepOnWith st _ = res at hinv' hl hd he hout ⊢
    simp only [Bool.and_eq_true]
    refine ⟨rfl, ⟨⟨hinv', ?_⟩, ?_⟩, ?_⟩
    all_goals
      cases hc : st.chanClosed
      · simp [Quint.List.foldl, hout, hl, hd, he, hc, hI.endSentOpen hc, «by_vm::alpha_jobToSession»,
          «by_vm::f_HostSession», «by_vm::alpha_c2h», «by_vm_session::may_toHost», «by_vm_session::send_toHost»]
      · simp [Quint.List.foldl, hout, hl, hd, he, hc, «by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
  | SLease r =>
    -- Leasing: VM `nextId` made for the lease, and asked for, or failed if the session is closing.
    have hnid : («session_component::withNext» st.s).nextId = st.s.nextId := by
      unfold «session_component::withNext»; split <;> rfl
    have hrecv : «session_component::receive_jobIn» st (.SLease r) =
        stepOnWith st («host_session::request» (leasePre (input' («session_component::withNext» st.s) st.chanClosed) r)
          (.LeaseReq st.s.nextId) (.Lease st.s.nextId)) := by
      unfold «session_component::receive_jobIn»
      rw [stepOn_lease, ← hnid]
      rfl
    obtain ⟨hn, hc, hsent, js, hposts⟩ := leasePre_spec st.s st.chanClosed r
    simp only []
    rw [hrecv]
    generalize leasePre _ r = p at hn hc hsent hposts ⊢
    rw [request_eq, hn.peerClosed]
    by_cases hpc : st.s.peerClosed = true
    · -- The session is closing: the request fails at once, `settle` posted with the first.
      simp only [hpc, ↓reduceIte, reject_eq, stepOnWith, Quint.List.foldl, hsent, hc, hposts, hn.rejected,
        List.foldl_ite, List.foldl_append, List.foldl_map, List.foldl_ignore, List.foldl, List.nil_append,
        Bool.and_not_self, Bool.or_false]
      simp only [Bool.and_eq_true]
      refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr
        (lease_shut hn hI (hI.chanOfPeer hpc) rfl rfl rfl rfl (hI.ownSettle' _)), ?_⟩, ?_⟩, ?_⟩
      all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
    · simp only [hpc, Bool.false_eq_true, ↓reduceIte, send_eq, hc]
      by_cases hcc : st.chanClosed = true
      · -- The channel closed: sending fails, every request waiting fails, and the session closes.
        by_cases hsc : st.s.closed = true <;>
        simp only [hcc, hsc, ↓reduceIte, stopPeer_eq, close_eq, hn.peerClosed, hn.closed, hn.rejected, hn.pending,
          hpc, Bool.false_eq_true, stepOnWith, Quint.List.foldl, hposts, hsent, List.foldl_ite, List.foldl_append,
          List.foldl_map, List.foldl_ignore, List.foldl, Bool.or_false, Bool.not_true, Bool.and_false]
        all_goals
          simp only [Bool.and_eq_true]
          refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr
            (lease_shut hn hI rfl rfl rfl rfl rfl (hI.ownSettle' _)), ?_⟩, ?_⟩, ?_⟩
          -- Nothing sent: closing a closed channel sends no end.
          all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
      · -- The lease asked of the host.
        simp only [hcc, Bool.false_eq_true, ↓reduceIte, stepOnWith, Quint.List.foldl, hposts, hsent,
          List.foldl_map, List.foldl_ignore, List.foldl, List.nil_append, Bool.and_not_self, Bool.or_false]
        have hcc' : st.chanClosed = false := Bool.eq_false_iff.mpr hcc
        simp only [Bool.and_eq_true]
        refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (lease_open hn hI hcc'), ?_⟩, ?_⟩, ?_⟩
        · simp [«by_vm::alpha_jobToSession»]
        all_goals
          have hn0 := hI.nextIdNonneg
          by_cases hnv : st.s.nextId = v
          · -- About the view: it may be leased, as it was not, and the stream not ended.
            have hl : v ∉ st.leased := fun h => by have := hI.leased h; omega
            have hes := hI.endSentOpen hcc'
            subst hnv
            simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h»,
              «by_vm_session::may_toHost», «by_vm_session::send_toHost», hl, hes, show ¬st.s.nextId < 0 by omega]
          · -- About another VM: nothing to the view.
            have hvn : ¬v = st.s.nextId := fun h => hnv h.symm
            simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h», hnv, hvn,
              show ¬st.s.nextId < 0 by omega]
  | SDispose r =>
    -- Disposing of a lease's VM: marked as being disposed of, and its request sent, or failed if the
    -- session is closing.
    have hrecv : «session_component::receive_jobIn» st (.SDispose r) =
        stepOnWith st («host_session::sDispose» (input st st.s) r) := by
      unfold «session_component::receive_jobIn»; rw [stepOn_eq st _ (by simp)]; rfl
    simp only []
    rw [hrecv]
    unfold «host_session::sDispose»
    dsimp only
    split
    · -- Nothing to dispose of: the step changes nothing.
      obtain ⟨hst, hout⟩ := stepOnWith_quiet' st st.s _ (Quiet.rfl' (input st st.s))
      simp only [input] at hst hout
      simp only [input, hst, hout, (invS_iff _ _ _ _ _ _).mpr hI]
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
      simp only [request_eq]
      by_cases hpc : st.s.peerClosed = true
      · -- The session is closing: the request fails at once, `settle` posted with the first.
        simp only [input, hpc, ↓reduceIte, reject_eq, «host_session::updVm», stepOnWith, Quint.List.foldl,
          List.foldl_ite, List.foldl, List.nil_append, Bool.and_not_self, Bool.or_false]
        simp only [Bool.and_eq_true]
        refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr
          (dispose_shut hI (hI.chanOfPeer hpc) rfl rfl rfl rfl (hI.ownSettle' _)), ?_⟩, ?_⟩, ?_⟩
        -- Nothing sent to the host, and nothing of the job's request to the view.
        all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
      · simp only [input, hpc, Bool.false_eq_true, ↓reduceIte, «host_session::updVm», send_eq]
        by_cases hcc : st.chanClosed = true
        · -- The channel closed: sending fails, every request waiting fails, and the session closes.
          by_cases hsc : st.s.closed = true <;>
          simp only [hcc, hsc, ↓reduceIte, stopPeer_eq, close_eq, Bool.false_eq_true, stepOnWith, Quint.List.foldl,
            List.foldl_ite, List.foldl, List.nil_append, Bool.or_false, Bool.not_true, Bool.and_false]
          all_goals
            simp only [Bool.and_eq_true]
            refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (dispose_shut hI rfl rfl rfl rfl rfl (hI.ownSettle' _)), ?_⟩,
              ?_⟩, ?_⟩
            -- Nothing sent: closing a closed channel sends no end.
            all_goals simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession»]
        · -- The request sent.
          simp only [hcc, Bool.false_eq_true, ↓reduceIte, stepOnWith, Quint.List.foldl, List.foldl,
            List.nil_append, Bool.and_not_self, Bool.or_false]
          have hcc' : st.chanClosed = false := Bool.eq_false_iff.mpr hcc
          simp only [Bool.and_eq_true]
          refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (dispose_open hI hid hcc'), ?_⟩, ?_⟩, ?_⟩
          · simp [«by_vm::alpha_jobToSession»]
          all_goals
            by_cases hiv : «host_session::vmIdOf» st.s r = v
            · -- About the view: it may be disposed of, as it is leased, not yet disposed of, and the
              -- stream not ended.
              have hl : v ∈ st.leased := hI.openLeased hcc' (.inl (hiv ▸ hid))
              have hnd' : v ∉ st.disposed := fun h => by
                have := (hI.disposed h).2.2; rw [← hiv, hnd] at this; exact Bool.false_ne_true this
              have hes := hI.endSentOpen hcc'
              subst hiv
              simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h»,
                «by_vm_session::may_toHost», «by_vm_session::send_toHost», hl, hnd', hes,
                show ¬«host_session::vmIdOf» st.s r < 0 by omega]
            · -- About another VM: nothing to the view.
              have hvi : ¬v = «host_session::vmIdOf» st.s r := fun h => hiv h.symm
              simp [«by_vm::alpha_jobToSession», «by_vm::f_HostSession», «by_vm::alpha_c2h», hiv, hvi,
                show ¬«host_session::vmIdOf» st.s r < 0 by omega]
  | _ =>
    simp [«job_requests::accepts_jobIn»] at hacc

/-! ## The session's start, and the host's end -/

theorem R_init_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    R_init x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro _ _ _ _ _ _ _ _ _ v _
  unfold R_init
  simp only [Bool.and_eq_true]
  refine ⟨by simp [«by_vm::f_HostSession», «session_component::init»], (invS_iff _ _ _ _ _ _).mpr ?_⟩
  -- Nothing leased, waiting, or posted; the channel open.
  exact {
    nextIdNonneg := Int.le_refl _
    leased := fun h => by simp [«session_component::init»] at h
    disposed := fun h => by simp [«session_component::init»] at h
    endSent := fun h => absurd h Bool.false_ne_true
    isOpen := fun _ => ⟨rfl, rfl, rfl⟩
    openLeased := fun _ hw => by
      rcases hw with h | ⟨_, h, _⟩
      · simp [«session_component::init»] at h
      · exact absurd h List.not_mem_nil
    own := fun _ h => absurd h List.not_mem_nil }

theorem R_pool_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_pool_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_pool x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ m _ _ v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  have hI := (invS_iff _ _ _ _ _ _).mp hinv
  unfold R_pool
  rw [Quint.implies_eq_true]
  intro _
  -- The pool stops the host.
  have hrecv : «session_component::receive_pool» st m = stepOnWith st («host_session::end» (input st st.s) .Stopped) := by
    unfold «session_component::receive_pool»; rw [stepOn_eq st _ (by simp)]; rfl
  obtain ⟨hinv', hl, hd, he, hout, -⟩ := end_step st .Stopped (job' := job) pool process wire v hinv
  simp only []
  rw [hrecv]
  generalize stepOnWith st _ = res at hinv' hl hd he hout ⊢
  simp only [Bool.and_eq_true]
  refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _ _).trans hinv', ?_⟩, ?_⟩, ?_⟩
  all_goals
    cases hc : st.chanClosed
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, hI.endSentOpen hc, «by_vm::alpha_pool», «by_vm::f_HostSession»,
        «by_vm::alpha_c2h», «by_vm_session::may_toHost», «by_vm_session::send_toHost»]
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, «by_vm::alpha_pool», «by_vm::f_HostSession»]

theorem R_process_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_process_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_process x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ _ m _ v hv h0
  have hinv : invS st job pool process wire v = true := h0 v hv
  have hI := (invS_iff _ _ _ _ _ _).mp hinv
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
  obtain ⟨hinv', hl, hd, he, hout, -⟩ := end_step st e (job' := job) pool process wire v hinv
  simp only []
  rw [hrecv]
  generalize stepOnWith st _ = res at hinv' hl hd he hout ⊢
  simp only [Bool.and_eq_true]
  refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _ _).trans hinv', ?_⟩, ?_⟩, ?_⟩
  all_goals
    cases hc : st.chanClosed
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, hI.endSentOpen hc, «by_vm::alpha_exit», «by_vm::f_HostSession»,
        «by_vm::alpha_c2h», «by_vm_session::may_toHost», «by_vm_session::send_toHost»]
    · simp [Quint.List.foldl, hout, hl, hd, he, hc, «by_vm::alpha_exit», «by_vm::f_HostSession»]

/-! ## What the host sends -/

theorem with_chanClosed (x : SessionState) (h : x.chanClosed = true) : { x with chanClosed := true } = x := by
  cases x; cases h; rfl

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
    refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _ _).trans hinv, ?_⟩, ?_⟩, ?_⟩
    all_goals simp [Quint.List.foldl, «by_vm_session::receive_wire», «by_vm_session::unchanged»]
  have hcc' : st.chanClosed = false := Bool.eq_false_iff.mpr hcc
  have hes := hI.endSentOpen hcc'
  -- An open channel's session is neither closed nor closing.
  obtain ⟨hsc, hpc, -⟩ := hI.isOpen hcc'
  rw [ite_eq_right hcc]
  cases m with
  | FromHostEnd =>
    -- The end of the host's stream closes the channel.
    simp only [Bool.and_eq_true]
    refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (hI.closed rfl (Int.le_refl _) rfl rfl
      (fun h => (hI.disposed h).2) hI.own), ?_⟩, ?_⟩, ?_⟩
    all_goals simp [Quint.List.foldl, «by_vm_session::receive_wire», «by_vm_session::unchanged»,
      «by_vm::f_HostSession»]
  | FromHostMsg h =>
    dsimp only
    split
    · -- One over the bound kills the host: it ends, lost.
      have hrecv : «session_component::stepOn» st .SKill = stepOnWith st («host_session::end» (input st st.s) .Lost) := by
        rw [stepOn_eq st _ (by simp)]; rfl
      obtain ⟨hinv', hl, hd, he, hout, hchan⟩ := end_step st .Lost (job' := job) pool process wire v hinv
      rw [hrecv]
      generalize stepOnWith st _ = res at hinv' hl hd he hout hchan ⊢
      rw [with_chanClosed _ hchan]
      simp only [Bool.and_eq_true]
      refine ⟨rfl, ⟨⟨(invS_env _ _ _ _ _ _ _ _ _ _).trans hinv', ?_⟩, ?_⟩, ?_⟩
      all_goals simp [Quint.List.foldl, hout, hl, hd, he, hcc', hes, «by_vm_session::receive_wire»,
        «by_vm_session::unchanged», «by_vm::f_HostSession», «by_vm::alpha_c2h», «by_vm_session::may_toHost»,
        «by_vm_session::send_toHost»]
    · -- A message the session reads.
      have hrecv : «session_component::stepOn» st (.SReceived h) =
          stepOnWith st («host_session::sReceived» (input st st.s) h) := by
        rw [stepOn_eq st _ (by simp)]; rfl
      rw [hrecv]
      rcases sReceived_cases (input st st.s) h with ha | ⟨y, hq, hb⟩
      · -- It answers requests, and sends nothing.
        obtain ⟨hst, hout⟩ := stepOnWith_answer st st.s _ ha
        rw [hst, hout]
        simp only [Bool.and_eq_true]
        refine ⟨rfl, ⟨⟨(invS_iff _ _ _ _ _ _).mpr (hI.sub ha.sub rfl rfl rfl rfl rfl), ?_⟩, ?_⟩, ?_⟩
        all_goals simp [Quint.List.foldl, «by_vm_session::receive_wire», «by_vm_session::unchanged»,
          «by_vm::f_HostSession»]
      · -- A breach: the host is lost, the channel closes with its end sent, and every request waiting
        -- fails.
        rw [hb]
        have hys : Skel y.s st.s := hq.skel
        obtain ⟨js, hbs, -, -, -, -, hbc, hbsent, hbposts⟩ :=
          breach_spec y (hys.closed.trans hsc) (hys.peerClosed.trans hpc)
        obtain ⟨js0, hyp⟩ := hq.posts
        obtain ⟨hst, hout⟩ := stepOnWith_unsent st _ (hbsent.trans hq.sent)
        have hown := stepOnWith_own st («host_session::breach» y) (js0 ++ js)
          (if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else []) (by
            rw [hbposts, hyp, hys.rejected, hys.pending]
            split <;> simp [input])
        rw [hst, hown, hout, hbc]
        have hshut := hI.closed (st' :=
            { st with s := («host_session::breach» y).s, chanClosed := true,
                      own := st.own ++ if st.s.rejected = [] ∧ st.s.pending ≠ [] then [SMsg.SSettle] else [],
                      endSent := st.endSent || (true && !st.chanClosed) }) rfl
          (Int.le_of_eq (hbs.nextId.trans hys.nextId).symm) rfl rfl
          (fun h => let ⟨_, hk, hdi⟩ := hI.disposed h
            ⟨(hbs.keys v).mpr ((hys.keys v).mpr hk), (hbs.disposing v).trans ((hys.disposing v).trans hdi)⟩)
          (hI.ownSettle (settle_only _))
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
    -- What it posted to itself is `settle`.
    cases hown : st.own with
    | nil => simp [«session_component::can», hown] at hcan
    | cons m rest =>
      have hm : m = .SSettle := hI.own m (by rw [hown]; exact List.mem_cons_self)
      subst hm
      have hstep : «session_component::step» st .ReadOwn =
          stepOnWith { st with own := rest } («host_session::sSettle» (input { st with own := rest } st.s)) := by
        unfold «session_component::step»
        rw [hown]
        exact stepOn_eq { st with own := rest } .SSettle (by simp)
      rw [hstep]
      have hq := tame_sSettle (input { st with own := rest } st.s)
      obtain ⟨hst, hout⟩ := stepOnWith_tame { st with own := rest } { st.s with rejected := [] } _ _ hq
      rw [hst, hout]
      simp only [Bool.and_eq_true]
      refine ⟨⟨⟨(invS_iff _ _ _ _ _ _).mpr (hI.settle hq.grows rfl rfl rfl rfl
        (fun m hm => by rw [hown]; exact List.mem_cons_of_mem _ hm)), ?_⟩, ?_⟩, ?_⟩
      all_goals simp [Quint.List.foldl, «by_vm::f_HostSession»]
  | RunEnded =>
    -- The channel's close handlers: each VM ends, the session shuts, and nothing is sent on the closed
    -- channel.
    have hcan' : st.chanClosed = true ∧ st.s.ended = false := by
      simpa [«session_component::can»] using hcan
    have hstep : «session_component::step» st .RunEnded = stepOnWith st («host_session::sEnded» (input st st.s)) := by
      unfold «session_component::step»
      exact stepOn_eq st .SEnded (by simp)
    rw [hstep]
    obtain ⟨y0, heq, hsk0, -, hch0, hse0, hpo0⟩ := sEnded_eq (input st st.s) hcan'.2
    obtain ⟨js, o, ho, hsk, hc, hse, hpo⟩ := shut_spec y0 («host_session::vmIds» y0.s) («host_session::closedExit» y0.s)
    rw [heq]
    obtain ⟨hst, hout⟩ := stepOnWith_unsent st _ (hse.trans hse0)
    have hown := stepOnWith_own st _ js o (by rw [hpo, hpo0]; simp [input])
    rw [hst, hown, hout, hc, hch0]
    have hshut := hI.closed (st' :=
        { st with s := («host_session::stopPeer» («host_session::reportLost» (Quint.Set.fold
                          («host_session::vmIds» y0.s) y0 (fun y id => «host_session::markExited» y id
                            («host_session::closedExit» y0.s) true)))).s,
                  chanClosed := true, own := st.own ++ o, endSent := st.endSent || (true && !st.chanClosed) }) rfl
      (Int.le_of_eq (hsk.nextId.trans hsk0.nextId).symm) rfl rfl
      (fun h => let ⟨_, hk, hdi⟩ := hI.disposed h
        ⟨(hsk.keys v).mpr ((hsk0.keys v).mpr hk), (hsk.disposing v).trans ((hsk0.disposing v).trans hdi)⟩)
      (hI.ownSettle ho)
    simp only [Bool.and_eq_true]
    refine ⟨⟨⟨(invS_iff _ _ _ _ _ _).mpr hshut, ?_⟩, ?_⟩, ?_⟩
    all_goals simp [Quint.List.foldl, hcan'.1, «by_vm::f_HostSession»]
