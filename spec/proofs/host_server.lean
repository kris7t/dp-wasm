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
  unfold «host_server::withRec» recAtR; split <;> simp_all
  split <;> simp_all [Quint.Map.get_put]
  grind

@[simp] theorem get_withRec_self (h : Host) (i : Int) :
    Quint.Map.get («host_server::withRec» h i).recs i = recAtR h.recs i := by
  unfold «host_server::withRec» recAtR; split <;> simp_all

@[simp] theorem recAtR_setBy (r : Std.ExtTreeMap Int HRec compare) (i v : Int) (f : HRec → HRec) :
    recAtR (Quint.Map.setBy r i f) v = if i = v then f (Quint.Map.get r i) else recAtR r v := by
  unfold recAtR; by_cases h : i = v <;> simp_all; grind

@[simp] theorem recAtR_mapBy (r : Std.ExtTreeMap Int HRec compare) (g : Int → HRec) (v : Int) :
    recAtR (Quint.Map.mapBy (Quint.Map.keys r) g) v = if v ∈ r then g v else «host::noRec» := by
  unfold recAtR; by_cases h : v ∈ r <;> simp_all

@[simp] theorem recAtR_empty (v : Int) : recAtR Quint.Map.empty v = «host::noRec» := by
  unfold recAtR; simp

/-- A record the map has is what `recAtR` reads: the steps read records with `get`, the invariant
through `recAt`. -/
@[grind =] theorem recAtR_of_mem {r : Std.ExtTreeMap Int HRec compare} {v : Int} (h : v ∈ r) :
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

@[simp] theorem settleRec_out (s : HS) (i : Int) :
    («host::settleRec» s i).out = s.out ++ settleOut i (Quint.Map.get s.h.recs i) := by
  unfold «host::settleRec» settleOut settles
  simp only []
  split <;> rename_i hd <;> simp_all <;> (try split) <;> (try split) <;> simp_all
  all_goals grind

@[simp] theorem mem_settleRec (s : HS) (i v : Int) (hi : i ∈ s.h.recs) :
    v ∈ («host::settleRec» s i).h.recs ↔ v ∈ s.h.recs := by
  unfold «host::settleRec»
  simp only []
  split <;> (try split) <;> (try split) <;> simp_all <;> grind

@[simp] theorem recAtR_settleRec (s : HS) (i v : Int) (hi : i ∈ s.h.recs) :
    recAtR («host::settleRec» s i).h.recs v =
      if i = v then settleOne (Quint.Map.get s.h.recs i) else recAtR s.h.recs v := by
  unfold «host::settleRec» settleOne settles
  simp only []
  by_cases hv : i = v
  · subst hv
    split <;> rename_i hd <;> simp_all [recAtR] <;> (try split) <;> (try split) <;> simp_all <;> grind
  · split <;> (try split) <;> (try split) <;> simp_all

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
  · rw [if_pos h, h]; rfl
  · rw [if_neg h, Bool.eq_false_iff.mpr h]; rfl
@[simp] theorem settleOne_confirmedEarly (r : HRec) :
    (settleOne r).confirmedEarly = (r.confirmedEarly || (settles r &&
      ((r.disposeWaiting || decide (r.phase = HPhase.HRejected)) && (decide (r.vm ≠ HVm.HNoVm) && !r.sentExit)))) := by
  unfold settleOne
  by_cases h : settles r = true
  · rw [if_pos h, h]; rfl
  · rw [if_neg h, Bool.eq_false_iff.mpr h]; simp only [Bool.false_and, Bool.or_false]
