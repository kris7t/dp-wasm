/-! `HostServer` refines the honest host's contract in the `by_vm` abstraction: the proofs of its steps
and of the requests it reads, written out. A step, or a request, is about one VM; what the mapping and
the invariant read of view `v` is `v`'s record, whether `v` was confirmed or refused, and a few shared
fields. So a step about another VM changes nothing `v` sees and tells `v` nothing (the frame), and one
about `v` itself is a computation on its one record. -/

local notation "fH" => «by_vm::f_HostServer»
local notation "invH" => «by_vm::inv_HostServer»

/-! ## What a step does -/

/-- The host's part of step `p`: what `step` hands to `sent`. -/
def hsOf (h : Host) (p : HostServerPick) : HS :=
  match p.v with
  | .CreateVm => «host::createVm» h p.id
  | .SettleLease => if p.booted = true then «host::bootOk» h p.id else «host::bootReject» h p.id
  | .VmEnds r => «host::vmExit» h p.id r
  | .VmStopped => «host::vmExit» h p.id .Disposed

theorem step_eq (s : HostServerState) (p : HostServerPick) :
    «host_server::step» s p = «host_server::sent» s (hsOf s.h p) := by
  unfold «host_server::step» hsOf; cases p.v <;> rfl

/-- The VM a message from the host is about, as `alpha_h2c` reads it (-1 if none). -/
def h2cId (m : H2C) : Int :=
  match m with
  | .LeaseOk i | .LeaseErr i | .DisposeOk i | .DisposeErr i | .ExitedInvalid i => i
  | .Exited e => e.id
  | _ => -1

/-- `HS` `hs` is a step of host `h` about VM `i` alone. -/
structure About (h : Host) (i : Int) (hs : HS) : Prop where
  lastId : hs.h.lastId = h.lastId
  exited : hs.h.exited = h.exited
  keys : ∀ v, v ∈ hs.h.recs ↔ v ∈ h.recs
  others : ∀ v, i ≠ v → recAtR hs.h.recs v = recAtR h.recs v
  out : ∀ m ∈ hs.out, h2cId m = i

theorem about_updRec (h : Host) (i : Int) (f : HRec → HRec) (hi : i ∈ h.recs) :
    About h i («host::updRec» { h := h, out := [] } i f) where
  lastId := rfl
  exited := rfl
  keys v := by simp [«host::updRec»]; grind
  others v hv := by simp [«host::updRec», hv]
  out m hm := by simp [«host::updRec»] at hm

theorem about_emit {h : Host} {i : Int} {hs : HS} (m : H2C) (ha : About h i hs) (hm : h2cId m = i) :
    About h i («host::emit» hs m) where
  lastId := ha.lastId
  exited := ha.exited
  keys := ha.keys
  others := ha.others
  out m' hm' := by
    simp only [«host::emit», List.mem_append, List.mem_singleton] at hm'
    rcases hm' with hm' | rfl
    · exact ha.out m' hm'
    · exact hm

theorem about_settleRec {h : Host} {i : Int} {hs : HS} (ha : About h i hs) (hi : i ∈ h.recs) :
    About h i («host::settleRec» hs i) where
  lastId := by rw [settleRec_lastId, ha.lastId]
  exited := by rw [settleRec_exited, ha.exited]
  keys v := by rw [mem_settleRec hs i v ((ha.keys i).mpr hi), ha.keys]
  others v hv := by rw [recAtR_settleRec hs i v ((ha.keys i).mpr hi), if_neg hv, ha.others v hv]
  out m hm := by
    rw [settleRec_out] at hm
    simp only [List.mem_append] at hm
    rcases hm with hm | hm
    · exact ha.out m hm
    · unfold settleOut at hm
      split at hm
      · simp only [List.mem_append] at hm
        rcases hm with hm | hm <;> (split at hm <;> simp at hm) <;> (subst hm; rfl)
      · simp at hm

theorem about_hsOf (h : Host) (p : HostServerPick) (hi : p.id ∈ h.recs) : About h p.id (hsOf h p) := by
  obtain ⟨booted, i, ev⟩ := p
  simp only at hi ⊢
  cases ev with
  | CreateVm => exact about_updRec h i _ hi
  | SettleLease =>
    unfold hsOf; simp only
    split
    · unfold «host::bootOk»; exact about_settleRec (about_emit _ (about_updRec h i _ hi) rfl) hi
    · unfold «host::bootReject»; exact about_settleRec (about_updRec h i _ hi) hi
  | VmEnds r => unfold hsOf «host::vmExit»; exact about_settleRec (about_emit _ (about_updRec h i _ hi) rfl) hi
  | VmStopped => unfold hsOf «host::vmExit»; exact about_settleRec (about_emit _ (about_updRec h i _ hi) rfl) hi


/-! ## What the mapping and the invariant read of view `v` -/

/-- Two hosts with the same keys have the same set of keys. -/
theorem keys_eq {r r' : Std.ExtTreeMap Int HRec compare} (hk : ∀ x, x ∈ r' ↔ x ∈ r) :
    Quint.Map.keys r' = Quint.Map.keys r :=
  Std.ExtTreeSet.ext_mem (fun k => by simp [hk])

theorem mem_congr {a b : Std.ExtTreeSet Int compare} {v : Int} (h : v ∈ a ↔ v ∈ b) :
    Quint.Set.mem v a = Quint.Set.mem v b := by
  simp [h]

/-- The invariant at `v` reads `v`'s record, whether `v` was confirmed or refused, the keys, and the
shared fields. -/
theorem invH_congr {st st' : HostServerState} (e : HostRequestsState) (v : Int)
    (hr : recAtR st'.h.recs v = recAtR st.h.recs v) (hk : ∀ x, x ∈ st'.h.recs ↔ x ∈ st.h.recs)
    (hex : st'.h.exited = st.h.exited) (hl : st'.h.lastId = st.h.lastId)
    (hc : v ∈ st'.confirmed ↔ v ∈ st.confirmed) (hf : v ∈ st'.refused ↔ v ∈ st.refused) :
    invH st' e v = invH st e v := by
  unfold «by_vm::inv_HostServer»
  simp only [recAt_eq, hr, hex, hl, keys_eq hk, mem_congr hc, mem_congr hf]

/-- So does the mapping, but for the keys and `lastId`. -/
theorem fH_congr {st st' : HostServerState} (v : Int)
    (hr : recAtR st'.h.recs v = recAtR st.h.recs v) (hex : st'.h.exited = st.h.exited)
    (hc : v ∈ st'.confirmed ↔ v ∈ st.confirmed) (hf : v ∈ st'.refused ↔ v ∈ st.refused) :
    fH st' v = fH st v := by
  unfold «by_vm::f_HostServer»
  simp only [recAt_eq, hr, hex, mem_congr hc, mem_congr hf]

/-! ## What a step tells -/

theorem mem_confirms (out : List H2C) (x : Int) : ∀ init : Std.ExtTreeSet Int compare,
    x ∈ Quint.List.foldl out init (fun ids m =>
      match m with | .DisposeOk id => Quint.Set.union ids (Quint.Set.ofList [id]) | _ => ids)
      ↔ x ∈ init ∨ H2C.DisposeOk x ∈ out := by
  induction out with
  | nil => simp
  | cons m out ih => intro init; cases m <;> simp [Quint.List.foldl] at ih ⊢ <;> rw [ih] <;> simp <;> grind

theorem mem_refuses (out : List H2C) (x : Int) : ∀ init : Std.ExtTreeSet Int compare,
    x ∈ Quint.List.foldl out init (fun ids m =>
      match m with | .LeaseErr id => Quint.Set.union ids (Quint.Set.ofList [id]) | _ => ids)
      ↔ x ∈ init ∨ H2C.LeaseErr x ∈ out := by
  induction out with
  | nil => simp
  | cons m out ih => intro init; cases m <;> simp [Quint.List.foldl] at ih ⊢ <;> rw [ih] <;> simp <;> grind

/-- What `alpha_h2c` tells view `v` of a message about another VM, not negative: nothing. -/
theorem alpha_other (m : H2C) (v : Int) (h0 : 0 ≤ h2cId m) (hv : h2cId m ≠ v) :
    «by_vm::alpha_h2c» (.FromHostMsg m) v = [] := by
  cases m <;> simp_all [«by_vm::alpha_h2c», h2cId] <;> omega


theorem replies_eq (out : List H2C) : ∀ acc : List FromHostFrame,
    Quint.List.foldl out acc (fun l m => l ++ [FromHostFrame.FromHostMsg m]) =
      acc ++ out.map FromHostFrame.FromHostMsg := by
  induction out with
  | nil => intro; simp [Quint.List.foldl]
  | cons m out ih => intro acc; simp only [Quint.List.foldl] at ih ⊢; simp [ih]

/-- A fold of the contract over messages α tells the view nothing of leaves it where it was. -/
theorem fold_silent {β : Type} (l : List FromHostFrame) (v : Int) (g : β → FromHostP → β)
    (h : ∀ x ∈ l, «by_vm::alpha_h2c» x v = []) (init : β) :
    Quint.List.foldl l init (fun a x => Quint.List.foldl («by_vm::alpha_h2c» x v) a g) = init := by
  induction l generalizing init with
  | nil => rfl
  | cons x l ih =>
    simp only [Quint.List.foldl, List.foldl] at ih ⊢
    rw [h x List.mem_cons_self]
    exact ih (fun y hy => h y (List.mem_cons_of_mem _ hy)) init

theorem mem_confirms' (out : List H2C) (x : Int) :
    x ∈ «host_server::confirms» out ↔ H2C.DisposeOk x ∈ out :=
  (mem_confirms out x _).trans (by simp)

theorem mem_refuses' (out : List H2C) (x : Int) :
    x ∈ «host_server::refuses» out ↔ H2C.LeaseErr x ∈ out :=
  (mem_refuses out x _).trans (by simp)

/-- The invariant keeps the keys not negative. -/
theorem keys_nonneg {st : HostServerState} {e : HostRequestsState} {v : Int} (h : invH st e v = true) :
    ∀ x ∈ st.h.recs, 0 ≤ x := by
  intro x hx
  unfold «by_vm::inv_HostServer» at h
  simp only [Bool.and_eq_true, Quint.Set.forall_eq_true, Quint.Map.mem_keys, decide_eq_true_eq] at h
  exact h.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.2 x hx

theorem mem_picks {s : HostServerState} {p : HostServerPick} (hp : p ∈ «host_server::picks» s) :
    p.id ∈ s.h.recs := by
  simp [«host_server::picks»] at hp
  grind

/-- A step about a VM other than the view keeps the view's invariant and mapping, and tells it nothing. -/
theorem step_frame (s : HostServerState) (e : HostRequestsState) (v : Int) (p : HostServerPick)
    (hid : p.id ∈ s.h.recs) (hpv : p.id ≠ v) (h0 : 0 ≤ p.id) :
    invH («host_server::step» s p).s e v = invH s e v ∧ fH («host_server::step» s p).s v = fH s v ∧
      (∀ x ∈ («host_server::step» s p).out.replies, «by_vm::alpha_h2c» x v = []) ∧
      («host_server::step» s p).out.exit = [] := by
  have ha := about_hsOf s.h p hid
  have hnot : ∀ m ∈ (hsOf s.h p).out, h2cId m ≠ v := fun m hm => by rw [ha.out m hm]; exact hpv
  have hc : v ∈ Quint.Set.union s.confirmed («host_server::confirms» (hsOf s.h p).out) ↔ v ∈ s.confirmed := by
    rw [Quint.Set.mem_union, mem_confirms']
    exact ⟨fun h => h.resolve_right (fun hm => hnot _ hm rfl), Or.inl⟩
  have hf : v ∈ Quint.Set.union s.refused («host_server::refuses» (hsOf s.h p).out) ↔ v ∈ s.refused := by
    rw [Quint.Set.mem_union, mem_refuses']
    exact ⟨fun h => h.resolve_right (fun hm => hnot _ hm rfl), Or.inl⟩
  rw [step_eq]
  refine ⟨invH_congr e v (ha.others v hpv) ha.keys ha.exited ha.lastId hc hf,
    fH_congr v (ha.others v hpv) ha.exited hc hf, ?_, rfl⟩
  intro x hx
  simp only [«host_server::sent», replies_eq, List.nil_append, List.mem_map] at hx
  obtain ⟨m, hm, rfl⟩ := hx
  exact alpha_other m v (by rw [ha.out m hm]; exact h0) (hnot m hm)


/-! ## A step about the view itself -/

/-- The VM's record after step `p`'s own update, before settling. -/
def pre (p : HostServerPick) (r : HRec) : HRec :=
  match p.v with
  | .CreateVm => { r with vm := if r.aborted = true then .HStopping else .HBooting }
  | .SettleLease =>
    if p.booted = true then { r with phase := .HResolved, vm := if r.vm = .HBooting then .HRunning else r.vm }
    else { r with phase := .HRejected, vm := «host::stopVm» r.vm }
  | .VmEnds reason => { r with vm := .HEnded reason, sentExit := true }
  | .VmStopped => { r with vm := .HEnded .Disposed, sentExit := true }

/-- The VM's record after step `p`. -/
def recOwn (p : HostServerPick) (r : HRec) : HRec :=
  match p.v with
  | .CreateVm => pre p r
  | _ => settleOne (pre p r)

/-- What step `p` sends. -/
def outOwn (p : HostServerPick) (r : HRec) : List H2C :=
  match p.v with
  | .CreateVm => []
  | .SettleLease => (if p.booted = true then [.LeaseOk p.id] else []) ++ settleOut p.id (pre p r)
  | .VmEnds reason => [.Exited { id := p.id, reason := reason }] ++ settleOut p.id (pre p r)
  | .VmStopped => [.Exited { id := p.id, reason := .Disposed }] ++ settleOut p.id (pre p r)

theorem own_rec (h : Host) (p : HostServerPick) (hi : p.id ∈ h.recs) :
    recAtR (hsOf h p).h.recs p.id = recOwn p (recAtR h.recs p.id) := by
  obtain ⟨booted, i, ev⟩ := p
  simp only at hi ⊢
  have hg : Quint.Map.get h.recs i = recAtR h.recs i := (recAtR_of_mem hi).symm
  cases ev <;> (try cases booted) <;>
    simp [hsOf, recOwn, pre, «host::createVm», «host::bootOk», «host::bootReject», «host::vmExit»,
      «host::updRec», «host::emit», hi, hg]

theorem own_out (h : Host) (p : HostServerPick) (hi : p.id ∈ h.recs) :
    (hsOf h p).out = outOwn p (recAtR h.recs p.id) := by
  obtain ⟨booted, i, ev⟩ := p
  simp only at hi ⊢
  have hg : Quint.Map.get h.recs i = recAtR h.recs i := (recAtR_of_mem hi).symm
  cases ev <;> (try cases booted) <;>
    simp [hsOf, outOwn, pre, «host::createVm», «host::bootOk», «host::bootReject», «host::vmExit»,
      «host::updRec», «host::emit», hi, hg, -settleOut, -settles]


set_option maxHeartbeats 2000000 in
theorem R_steps_holds : ∀ x0 x1 x2 x3, gen_view x3 = true →
    (∀ w, gen_view w = true → R_steps_h0 x0 x1 x2 x3 w = true) → R_steps x0 x1 x2 x3 = true := by
  intro s e m v hv h0
  have hinv : invH s e v = true := h0 v hv
  unfold R_steps
  rw [Quint.Set.forall_eq_true]
  intro p hp
  rw [Quint.implies_eq_true]
  intro hc
  have hid := mem_picks hp
  by_cases hpv : p.id = v
  · -- A step about the view: its record and what it sends, from `own_rec` and `own_out`.
    obtain ⟨booted, i, ev⟩ := p
    simp only at hpv hid hc
    subst hpv
    have ha := about_hsOf s.h ⟨booted, i, ev⟩ hid
    have hr := own_rec s.h ⟨booted, i, ev⟩ hid
    have ho := own_out s.h ⟨booted, i, ev⟩ hid
    have hn := keys_nonneg hinv i hid
    simp only []
    rw [step_eq]
    simp only [«host_server::sent», replies_eq, List.nil_append, ho]
    unfold «by_vm::inv_HostServer» «by_vm::f_HostServer» at *
    unfold «host_server::can» at hc
    simp only [recAt_eq, hr, ha.exited, ha.lastId, keys_eq ha.keys, Quint.Set.mem_eq_decide,
      Quint.Set.mem_union, mem_confirms', mem_refuses'] at hinv hc ⊢
    try simp only at hc ⊢
    -- The pick is one of the host's: for a VM's own end, one of the reasons it may end for.
    simp [«host_server::picks»] at hp
    generalize recAtR s.h.recs i = r at *
    obtain ⟨aborted, ce, dw, phase, removed, sentExit, vm⟩ := r
    cases ev <;> (try cases booted) <;>
      simp [outOwn, recOwn, pre, settleOut, settles, «host::stopVm», «host::vmLive», «host::vmEnded»,
        Quint.List.foldl, «by_vm::alpha_h2c», «by_vm::inv_ToHost», hn] at hinv hc hp ⊢ <;>
      cases phase <;> cases vm <;> simp at hinv hc ⊢ <;> grind
  · obtain ⟨hi', hf', hr', he'⟩ := step_frame s e v p hid hpv (keys_nonneg hinv _ hid)
    simp only []
    rw [he', fold_silent _ v _ hr', hi', hf', hinv]
    simp [Quint.List.foldl]

/-! ## A request -/

/-- The id a request is about. -/
def c2hId (c : C2H) : Int := match c with | .Lease i | .Dispose i => i

/-- `hs` is host `h` serving a request about VM `i`: `lastId` may grow, a record for `i` may appear, and
no other record changes. -/
structure AboutReq (h : Host) (i : Int) (hs : HS) : Prop where
  exited : hs.h.exited = h.exited
  lastId : h.lastId ≤ hs.h.lastId
  keys : ∀ v, v ∈ hs.h.recs ↔ v = i ∨ v ∈ h.recs
  others : ∀ v, i ≠ v → recAtR hs.h.recs v = recAtR h.recs v
  out : ∀ m ∈ hs.out, h2cId m = i

/-- What holds of both branches holds of the `if`, whatever its condition. -/
theorem ite_of {α : Type} {P : α → Prop} {c : Prop} [Decidable c] {a b : α} (ha : P a) (hb : P b) :
    P (if c then a else b) := by
  split <;> assumption

theorem aboutReq_serve (h : Host) (c : C2H) :
    AboutReq h (c2hId c) («host::serve» («host_server::withRec» h (c2hId c)) c) := by
  cases c with
  | Lease i =>
    unfold «host::serve»; simp only [c2hId]
    split
    · exact ⟨by simp [«host::emit»], by simp [«host::emit»], by simp [«host::emit»],
        fun v _ => by simp [«host::emit»], fun m hm => by simp [«host::emit»] at hm; subst hm; rfl⟩
    · rename_i hl
      refine ⟨by simp [«host::updRec»], by simp [«host::updRec»] at hl ⊢; omega, fun v => by simp [«host::updRec»], fun v hv => by simp [«host::updRec», hv],
        fun m hm => by simp [«host::updRec»] at hm⟩
  | Dispose i =>
    unfold «host::serve»; simp only [c2hId]
    split
    · exact ⟨by simp [«host::emit»], by simp [«host::emit»], by simp [«host::emit»],
        fun v _ => by simp [«host::emit»], fun m hm => by simp [«host::emit»] at hm; subst hm; rfl⟩
    · apply ite_of
      · exact ⟨by simp [«host::updRec»], by simp [«host::updRec»], fun v => by simp [«host::updRec»],
          fun v hv => by simp [«host::updRec», hv], fun m hm => by simp [«host::updRec»] at hm⟩
      · exact ⟨by simp [«host::emit»], by simp [«host::emit»], by simp [«host::emit»],
          fun v _ => by simp [«host::emit»], fun m hm => by simp [«host::emit»] at hm; subst hm; rfl⟩


/-- The invariant at `v` after a request about another VM `i`: as before, but for `lastId`, which may
grow, the keys and the leases asked, which may gain `i`, not negative. -/
theorem invH_req {st st' : HostServerState} {e e' : HostRequestsState} {v i : Int}
    (hr : recAtR st'.h.recs v = recAtR st.h.recs v) (hk : ∀ x, x ∈ st'.h.recs ↔ x = i ∨ x ∈ st.h.recs)
    (hex : st'.h.exited = st.h.exited) (hl : st.h.lastId ≤ st'.h.lastId)
    (hc : v ∈ st'.confirmed ↔ v ∈ st.confirmed) (hf : v ∈ st'.refused ↔ v ∈ st.refused)
    (hle : ∀ x, x ∈ e'.leased ↔ x = i ∨ x ∈ e.leased) (hd : v ∈ e'.disposed ↔ v ∈ e.disposed)
    (hend : e'.ended = e.ended) (hi : 0 ≤ i) (hiv : i ≠ v) (h : invH st e v = true) :
    invH st' e' v = true := by
  unfold «by_vm::inv_HostServer» «by_vm::inv_ToHost» at *
  have hvi : v ≠ i := fun e => hiv e.symm
  simp [recAt_eq, hr, hex, hend, hc, hf, hd, hk, hle, hvi] at h ⊢
  grind (splits := 100)


set_option maxHeartbeats 2000000 in
theorem R_requests_holds : ∀ x0 x1 x2 x3, gen_view x3 = true →
    (∀ w, gen_view w = true → R_requests_h0 x0 x1 x2 x3 w = true) → R_requests x0 x1 x2 x3 = true := by
  intro s e m v hv h0
  have hinv : invH s e v = true := h0 v hv
  have hv0 : 0 ≤ v := by simpa [gen_view, «by_vm::isView»] using hv
  unfold R_requests
  rw [Quint.implies_eq_true]
  intro hacc
  cases m with
  | ToHostEnd =>
    -- The end of the coordinator's stream: every record is disposed of, the host exits.
    unfold «by_vm::inv_HostServer» «by_vm::f_HostServer» at *
    simp [«host_server::receive_requests», «host_server::accepts_requests», «host::hostEof»,
      «host_requests::accepts_requests», «host_requests::receive_requests», «by_vm::alpha_c2h», Quint.List.foldl,
      «by_vm::alpha_exit», «by_vm::alpha_h2c», «by_vm::inv_ToHost», recAt_eq] at hinv hacc ⊢
    by_cases hm : v ∈ s.h.recs
    · have hg : Quint.Map.get s.h.recs v = recAtR s.h.recs v := (recAtR_of_mem hm).symm
      simp only [hm, hg, ite_true] at hinv ⊢
      generalize recAtR s.h.recs v = r at *
      obtain ⟨aborted, ce, dw, phase, removed, sentExit, vm⟩ := r
      cases phase <;> cases vm <;> simp [«host::vmLive», «host::vmEnded»] at hinv ⊢ <;> grind
    · simp [recAtR, hm] at hinv ⊢
      grind
  | ToHostMsg c =>
    have hrq : «host_server::receive_requests» s (.ToHostMsg c) =
        «host_server::sent» s («host::serve» («host_server::withRec» s.h (c2hId c)) c) := by
      cases c <;> rfl
    have ha := aboutReq_serve s.h c
    have hi0 : 0 ≤ c2hId c := by
      cases c <;> simp [«host_requests::accepts_requests», c2hId] at hacc ⊢
      · exact hacc.2.1
      · have := keys_nonneg hinv
        unfold «by_vm::inv_HostServer» «by_vm::inv_ToHost» at hinv
        simp [Bool.and_eq_true, Quint.Set.forall_eq_true] at hinv
        grind
    have hex0 : s.h.exited = false := by
      unfold «by_vm::inv_HostServer» at hinv
      simp [«host_requests::accepts_requests»] at hacc
      simp [Bool.and_eq_true] at hinv
      grind
    by_cases hiv : c2hId c = v
    · -- A request about the view: `serve`'s conditions decided first, then computed on its record.
      subst hiv
      have hg : Quint.Map.get («host_server::withRec» s.h (c2hId c)).recs (c2hId c) =
          recAtR s.h.recs (c2hId c) := get_withRec_self _ _
      unfold «by_vm::inv_HostServer» «by_vm::f_HostServer» at *
      cases c with
      | Lease i =>
        simp only [c2hId] at *
        by_cases hl : i ≤ s.h.lastId <;>
          simp [hl, «host_server::receive_requests», «host_server::accepts_requests», «host::serve»,
            «host::emit», «host::updRec», «host_server::sent», replies_eq, mem_confirms', mem_refuses',
            «host_requests::accepts_requests», «host_requests::receive_requests», «by_vm::alpha_c2h»,
            Quint.List.foldl, «by_vm::alpha_h2c», «by_vm::inv_ToHost», recAt_eq, hg, hex0, hv0] at hinv hacc ⊢ <;>
          generalize recAtR s.h.recs i = r at * <;>
          grind (splits := 100)
      | Dispose i =>
        simp only [c2hId] at *
        by_cases hl : s.h.lastId < i
        · simp [hl, «host_server::receive_requests», «host_server::accepts_requests», «host::serve»,
            «host::emit», «host::updRec», «host_server::sent», replies_eq, mem_confirms', mem_refuses',
            «host_requests::accepts_requests», «host_requests::receive_requests», «by_vm::alpha_c2h»,
            Quint.List.foldl, «by_vm::alpha_h2c», «by_vm::inv_ToHost», recAt_eq, hg, hex0, hv0] at hinv hacc ⊢
          generalize recAtR s.h.recs i = r at *
          grind (splits := 100)
        · by_cases hb : (recAtR s.h.recs i).phase ≠ HPhase.HNone ∧ (recAtR s.h.recs i).removed = false <;>
            simp [hl, hb, «host_server::receive_requests», «host_server::accepts_requests», «host::serve»,
              «host::emit», «host::updRec», «host_server::sent», replies_eq, mem_confirms', mem_refuses',
              «host_requests::accepts_requests», «host_requests::receive_requests», «by_vm::alpha_c2h»,
              Quint.List.foldl, «by_vm::alpha_h2c», «by_vm::inv_ToHost», recAt_eq, hg, hex0, hv0,
              «host::stopVm»] at hinv hacc ⊢ <;>
            generalize recAtR s.h.recs i = r at * <;>
            grind (splits := 100)
    · -- A request about another VM: the view sees nothing of it.
      have hnot : ∀ m ∈ («host::serve» («host_server::withRec» s.h (c2hId c)) c).out, h2cId m ≠ v :=
        fun m hm => by rw [ha.out m hm]; exact hiv
      have hvi : v ≠ c2hId c := fun h => hiv h.symm
      have hc : v ∈ Quint.Set.union s.confirmed («host_server::confirms»
          («host::serve» («host_server::withRec» s.h (c2hId c)) c).out) ↔ v ∈ s.confirmed := by
        rw [Quint.Set.mem_union, mem_confirms']
        exact ⟨fun h => h.resolve_right (fun hm => hnot _ hm rfl), Or.inl⟩
      have hf : v ∈ Quint.Set.union s.refused («host_server::refuses»
          («host::serve» («host_server::withRec» s.h (c2hId c)) c).out) ↔ v ∈ s.refused := by
        rw [Quint.Set.mem_union, mem_refuses']
        exact ⟨fun h => h.resolve_right (fun hm => hnot _ hm rfl), Or.inl⟩
      have hle : ∀ x, x ∈ («host_requests::receive_requests» e (.ToHostMsg c)).leased ↔
          x = c2hId c ∨ x ∈ e.leased := by
        cases c <;> simp [«host_requests::receive_requests», «host_requests::accepts_requests», c2hId] at hacc ⊢
        · grind
        · grind
      have hd : v ∈ («host_requests::receive_requests» e (.ToHostMsg c)).disposed ↔ v ∈ e.disposed := by
        cases c <;> simp [«host_requests::receive_requests», c2hId] at hvi ⊢ <;> grind
      have hend : («host_requests::receive_requests» e (.ToHostMsg c)).ended = e.ended := by
        cases c <;> rfl
      have hinv' := invH_req (st := s) (st' := («host_server::sent» s
          («host::serve» («host_server::withRec» s.h (c2hId c)) c)).s)
        (ha.others v hiv) ha.keys ha.exited ha.lastId hc hf hle hd hend hi0 hiv hinv
      have hf' : fH («host_server::sent» s («host::serve» («host_server::withRec» s.h (c2hId c)) c)).s v =
          fH s v := fH_congr v (ha.others v hiv) ha.exited hc hf
      have hk1 : «by_vm::alpha_c2h» (.ToHostMsg c) v = [] := by
        cases c <;> simp only [c2hId] at hiv hi0 <;>
          simp [«by_vm::alpha_c2h», show ¬ _ < (0 : Int) from Int.not_lt.mpr hi0, hiv]
      have hr' : ∀ x ∈ («host_server::sent» s («host::serve» («host_server::withRec» s.h (c2hId c)) c)).out.replies,
          «by_vm::alpha_h2c» x v = [] := by
        intro x hx
        simp only [«host_server::sent», replies_eq, List.nil_append, List.mem_map] at hx
        obtain ⟨m, hm, rfl⟩ := hx
        exact alpha_other m v (by rw [ha.out m hm]; exact hi0) (hnot m hm)
      simp only []
      rw [hrq, hk1, fold_silent _ v _ hr', hinv', hf']
      simp [«host_server::accepts_requests», hex0, «host_server::sent», Quint.List.foldl]

