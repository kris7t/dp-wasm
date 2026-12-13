/-! The host's records (`host_server`), read through one function of the map, `recAtR`, with a lemma for
each way a step changes the map: `simp` rewrites with these instead of unfolding `recAt` and `withRec`,
whose `if`s would otherwise multiply in every conjunct of the invariant and the mapping. `parts.mjs` puts
this into every module that reads `host_server`. -/

/-- The record of VM `v` in `recs`; one never asked for if there is none (`recAt`). -/
def recAtR (recs : Std.ExtTreeMap Int HRec compare) (v : Int) : HRec :=
  if v ∈ recs then Quint.Map.get recs v else «host::noRec»

attribute [-simp] «host_server::recAt» «host_server::withRec»

@[simp] theorem recAt_eq (h : Host) (v : Int) : «host_server::recAt» h v = recAtR h.recs v := by
  unfold «host_server::recAt» recAtR; simp

@[simp] theorem withRec_lastId (h : Host) (i : Int) : («host_server::withRec» h i).lastId = h.lastId := by
  unfold «host_server::withRec»; split <;> rfl

@[simp] theorem withRec_exited (h : Host) (i : Int) : («host_server::withRec» h i).exited = h.exited := by
  unfold «host_server::withRec»; split <;> rfl

@[simp] theorem mem_withRec (h : Host) (i v : Int) :
    v ∈ («host_server::withRec» h i).recs ↔ v = i ∨ v ∈ h.recs := by
  unfold «host_server::withRec»; split <;> simp_all

@[simp] theorem recAtR_withRec (h : Host) (i v : Int) :
    recAtR («host_server::withRec» h i).recs v = recAtR h.recs v := by
  unfold «host_server::withRec»
  split
  · rfl
  · -- A record never asked for, added: what `recAtR` read already.
    rename_i hi
    have hi' : i ∉ h.recs := fun h' => hi (by simpa using h')
    unfold recAtR
    by_cases hv : v = i
    · subst hv; simp [hi']
    · simp only [Quint.Map.mem_put, hv, false_or, Quint.Map.get_put_of_ne _ (Ne.symm hv)]

@[simp] theorem get_withRec_self (h : Host) (i : Int) :
    Quint.Map.get («host_server::withRec» h i).recs i = recAtR h.recs i := by
  unfold «host_server::withRec» recAtR; split <;> simp_all

@[simp] theorem recAtR_setBy (r : Std.ExtTreeMap Int HRec compare) (i v : Int) (f : HRec → HRec) :
    recAtR (Quint.Map.setBy r i f) v = if i = v then f (Quint.Map.get r i) else recAtR r v := by
  unfold recAtR
  by_cases h : i = v
  · subst h; simp
  · rw [ite_eq_right h]
    simp only [Quint.Map.mem_setBy, Ne.symm h, false_or, Quint.Map.get_setBy_of_ne _ h]

@[simp] theorem recAtR_mapBy (r : Std.ExtTreeMap Int HRec compare) (g : Int → HRec) (v : Int) :
    recAtR (Quint.Map.mapBy (Quint.Map.keys r) g) v = if v ∈ r then g v else «host::noRec» := by
  unfold recAtR; by_cases h : v ∈ r <;> simp_all

@[simp] theorem recAtR_empty (v : Int) : recAtR Quint.Map.empty v = «host::noRec» := by
  unfold recAtR; simp

/-- A record the map has is what `recAtR` reads: the steps read records with `get`, the invariant
through `recAt`. -/
theorem recAtR_of_mem {r : Std.ExtTreeMap Int HRec compare} {v : Int} (h : v ∈ r) :
    recAtR r v = Quint.Map.get r v := by
  unfold recAtR; simp [h]

/-! `settleRec`, through a function of the record settled: its branches are split only where a conjunct
needs them, not in every case of every step that settles. -/

/-- Whether `settleRec` settles record `r`. -/
def settles (r : HRec) : Bool :=
  (decide (r.phase = HPhase.HResolved) || decide (r.phase = HPhase.HRejected)) && !r.removed &&
    (decide (r.vm = HVm.HNoVm) || «host::vmEnded» r.vm)

/-- Record `r` once `settleRec` settled it. -/
def settleOne (r : HRec) : HRec :=
  if settles r then
    { r with removed := true,
             confirmedEarly := r.confirmedEarly ||
               ((r.disposeWaiting || decide (r.phase = HPhase.HRejected)) &&
                 (decide (r.vm ≠ HVm.HNoVm) && !r.sentExit)) }
  else r

/-- What `settleRec` sends of VM `i`, of record `r`: the disposal's reply, then the lease's failure. -/
def settleOut (i : Int) (r : HRec) : List H2C :=
  if settles r then
    (if r.disposeWaiting then [H2C.DisposeOk i] else []) ++
      (if r.phase = HPhase.HRejected then [H2C.LeaseErr i] else [])
  else []

attribute [-simp] «host::settleRec»

@[simp] theorem settleRec_lastId (s : HS) (i : Int) : («host::settleRec» s i).h.lastId = s.h.lastId := by
  unfold «host::settleRec»; simp only []; split <;> (try split) <;> (try split) <;> rfl

@[simp] theorem settleRec_exited (s : HS) (i : Int) : («host::settleRec» s i).h.exited = s.h.exited := by
  unfold «host::settleRec»; simp only []; split <;> (try split) <;> (try split) <;> rfl

/-- `settleRec` unfolded: whether it settles the record, then its two confirmations. -/
theorem settleRec_eq (s : HS) (i : Int) :
    «host::settleRec» s i =
      if settles (Quint.Map.get s.h.recs i) = true then
        let r := Quint.Map.get s.h.recs i
        let early := decide (r.vm ≠ HVm.HNoVm) && !r.sentExit
        let s1 := «host::updRec» s i fun x => { x with removed := true }
        let s2 := if r.disposeWaiting = true then «host::confirm» s1 i (H2C.DisposeOk i) early else s1
        if decide (r.phase = HPhase.HRejected) = true then «host::confirm» s2 i (H2C.LeaseErr i) early else s2
      else s := by
  unfold «host::settleRec» «host::recOf»
  dsimp only
  by_cases hs : settles (Quint.Map.get s.h.recs i) = true
  · rw [ite_eq_left hs, ite_eq_right (by unfold settles at hs; rw [hs]; exact Bool.false_ne_true)]
  · have hf := Bool.eq_false_iff.mpr hs
    unfold settles at hf
    rw [ite_eq_right hs, ite_eq_left (by rw [hf]; rfl)]

theorem confirm_out (x : HS) (i : Int) (m : H2C) (e : Bool) : («host::confirm» x i m e).out = x.out ++ [m] := rfl

theorem confirm_recs (x : HS) (i : Int) (m : H2C) (e : Bool) :
    («host::confirm» x i m e).h.recs = Quint.Map.setBy x.h.recs i fun y => { y with confirmedEarly := y.confirmedEarly || e } :=
  rfl

theorem updRec_out (x : HS) (i : Int) (f : HRec → HRec) : («host::updRec» x i f).out = x.out := rfl

theorem updRec_recs (x : HS) (i : Int) (f : HRec → HRec) :
    («host::updRec» x i f).h.recs = Quint.Map.setBy x.h.recs i f := rfl

@[simp] theorem settleRec_out (s : HS) (i : Int) :
    («host::settleRec» s i).out = s.out ++ settleOut i (Quint.Map.get s.h.recs i) := by
  rw [settleRec_eq]
  unfold settleOut
  by_cases hs : settles (Quint.Map.get s.h.recs i) = true
  · rw [ite_eq_left hs, ite_eq_left hs]
    dsimp only
    by_cases hrj : (Quint.Map.get s.h.recs i).phase = HPhase.HRejected <;>
      by_cases hdw : (Quint.Map.get s.h.recs i).disposeWaiting = true <;>
      simp only [hrj, hdw, ↓reduceIte, Bool.false_eq_true, decide_true, decide_false, confirm_out, updRec_out,
        List.append_assoc, List.append_nil, List.nil_append]
  · rw [ite_eq_right hs, ite_eq_right hs, List.append_nil]

/-- Keys a map has stay as they are when one of them is updated. -/
theorem mem_setBy_rec {m : Std.ExtTreeMap Int HRec compare} {i : Int} (f : HRec → HRec) (hi : i ∈ m) (k : Int) :
    k ∈ Quint.Map.setBy m i f ↔ k ∈ m := by
  rw [Quint.Map.mem_setBy]
  exact ⟨fun h => h.elim (fun e => e ▸ hi) id, Or.inr⟩

@[simp] theorem mem_settleRec (s : HS) (i v : Int) (hi : i ∈ s.h.recs) :
    v ∈ («host::settleRec» s i).h.recs ↔ v ∈ s.h.recs := by
  rw [settleRec_eq]
  split
  · dsimp only
    split <;> split <;>
      simp only [confirm_recs, updRec_recs, Quint.Map.mem_setBy, or_iff_right_of_imp (fun h : v = i => h ▸ hi)]
  · exact .rfl

@[simp] theorem recAtR_settleRec (s : HS) (i v : Int) (hi : i ∈ s.h.recs) :
    recAtR («host::settleRec» s i).h.recs v =
      if i = v then settleOne (Quint.Map.get s.h.recs i) else recAtR s.h.recs v := by
  rw [settleRec_eq]
  unfold settleOne
  by_cases hs : settles (Quint.Map.get s.h.recs i) = true
  · rw [ite_eq_left hs]
    dsimp only
    by_cases hv : i = v
    · -- The record settled: removed, confirmed early if a confirmation went out before its exit.
      subst hv
      rw [ite_eq_left rfl, ite_eq_left hs]
      by_cases hrj : (Quint.Map.get s.h.recs i).phase = HPhase.HRejected <;>
        by_cases hdw : (Quint.Map.get s.h.recs i).disposeWaiting = true <;>
        simp only [hrj, hdw, ↓reduceIte, Bool.false_eq_true, confirm_recs, updRec_recs, recAtR_setBy,
          Quint.Map.get_setBy_self, decide_true, decide_false, Bool.false_or, Bool.true_and,
          Bool.false_and, Bool.or_false, Bool.or_assoc, Bool.or_self]
    · rw [ite_eq_right hv]
      split <;> split <;> simp only [confirm_recs, updRec_recs, recAtR_setBy, hv, ↓reduceIte]
  · rw [ite_eq_right hs]
    by_cases hv : i = v
    · subst hv; rw [ite_eq_left rfl, ite_eq_right hs, recAtR_of_mem hi]
    · rw [ite_eq_right hv]

attribute [simp] settles settleOut

/-! `settleOne`, field by field: unfolded, its `if` would be copied into each field read. -/

@[simp] theorem settleOne_phase (r : HRec) : (settleOne r).phase = r.phase := by
  unfold settleOne; split <;> rfl
@[simp] theorem settleOne_vm (r : HRec) : (settleOne r).vm = r.vm := by
  unfold settleOne; split <;> rfl
@[simp] theorem settleOne_aborted (r : HRec) : (settleOne r).aborted = r.aborted := by
  unfold settleOne; split <;> rfl
@[simp] theorem settleOne_disposeWaiting (r : HRec) : (settleOne r).disposeWaiting = r.disposeWaiting := by
  unfold settleOne; split <;> rfl
@[simp] theorem settleOne_sentExit (r : HRec) : (settleOne r).sentExit = r.sentExit := by
  unfold settleOne; split <;> rfl
@[simp] theorem settleOne_removed (r : HRec) : (settleOne r).removed = (settles r || r.removed) := by
  unfold settleOne
  by_cases h : settles r = true
  · rw [ite_eq_left h, h]; rfl
  · rw [ite_eq_right h, Bool.eq_false_iff.mpr h]; rfl
@[simp] theorem settleOne_confirmedEarly (r : HRec) :
    (settleOne r).confirmedEarly = (r.confirmedEarly || (settles r &&
      ((r.disposeWaiting || decide (r.phase = HPhase.HRejected)) && (decide (r.vm ≠ HVm.HNoVm) && !r.sentExit)))) := by
  unfold settleOne
  by_cases h : settles r = true
  · rw [ite_eq_left h, h]; rfl
  · rw [ite_eq_right h, Bool.eq_false_iff.mpr h]; simp only [Bool.false_and, Bool.or_false]
