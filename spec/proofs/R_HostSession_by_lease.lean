/-! `HostSession` refines its contract toward the job in the `by_lease` abstraction: the proofs, written
out. The view of lease `v` sees whether the job asked for it, gave it up, whether it was answered and its
VM's end reported, the channel, and how the host ends. Each is of the VM the lease's entry names
(`vmIdOf`); the invariant keeps every entry naming a VM of its lease, that VM the lease's only one, and every
message about a VM of a lease there could be (`Finds`).

A step tells the job about VMs; each primitive of the session that does (ending a VM, failing or granting
a lease, reporting the host lost, settling the requests that failed) takes the view's state as the
contract allows (`Told`), and they compose. -/

local notation "invL" => «by_lease::inv_HostSession»
local notation "fL" => «by_lease::f_HostSession»
local notation "vmIds" => «host_session::vmIds»
local notation "vmIdOf" => «host_session::vmIdOf»

-- Read through the lemmas below, not unfolded.
attribute [-simp] «by_lease::inv_HostSession» «by_lease::f_HostSession» «job_requests::receive_jobIn»

/-! ## Finding a lease's VM -/

/-- Each lease's entry names a VM the session has, of that lease. -/
def Entries (s : Session) : Prop :=
  ∀ r ∈ s.ids, Quint.Map.get s.ids r ∈ vmIds s ∧ (Quint.Map.get s.vms (Quint.Map.get s.ids r)).ref = r

/-- So a lease's VM, if any, is of it. -/
theorem Entries.cases {s : Session} (h : Entries s) (r : Int) :
    vmIdOf s r = -1 ∨ (vmIdOf s r ∈ vmIds s ∧ (Quint.Map.get s.vms (vmIdOf s r)).ref = r) := by
  by_cases hr : r ∈ s.ids
  · exact .inr (by rw [vmIdOf_of_mem hr (h r hr).1]; exact h r hr)
  · exact .inl (vmIdOf_of_not_mem hr)

/-- What telling the view of lease `v` about a VM needs: the entries, every VM of a lease there could be,
and only the VM its entry names of lease `v`. -/
structure Finds (s : Session) (v : Int) : Prop where
  entries : Entries s
  refs : ∀ w ∈ vmIds s, 0 ≤ (Quint.Map.get s.vms w).ref
  unique : ∀ w ∈ vmIds s, (Quint.Map.get s.vms w).ref = v → w = vmIdOf s v

/-- Sessions with the same VMs, of the same leases, and the same entries. -/
structure SameVms (a b : Session) : Prop where
  mem : ∀ w, w ∈ vmIds a ↔ w ∈ vmIds b
  ref : ∀ w, (Quint.Map.get a.vms w).ref = (Quint.Map.get b.vms w).ref
  ids : a.ids = b.ids

theorem SameVms.vmIdOf {a b : Session} (h : SameVms a b) (r : Int) : vmIdOf a r = vmIdOf b r :=
  vmIdOf_congr h.ids h.mem r

theorem SameVms.trans {a b c : Session} (h₁ : SameVms a b) (h₂ : SameVms b c) : SameVms a c :=
  ⟨fun w => (h₁.mem w).trans (h₂.mem w), fun w => (h₁.ref w).trans (h₂.ref w), h₁.ids.trans h₂.ids⟩

theorem Skel.same {a b : Session} (h : Skel a b) : SameVms a b := ⟨h.vmIds, h.ref, h.ids⟩

theorem Finds.congr {a b : Session} {v : Int} (h : Finds b v) (hs : SameVms a b) : Finds a v where
  entries r hr := by
    rw [hs.ids] at hr ⊢
    obtain ⟨h1, h2⟩ := h.entries r hr
    exact ⟨(hs.mem _).mpr h1, (hs.ref _).trans h2⟩
  refs w hw := by rw [hs.ref]; exact h.refs w ((hs.mem w).mp hw)
  unique w hw he := by rw [hs.vmIdOf]; rw [hs.ref] at he; exact h.unique w ((hs.mem w).mp hw) he

/-- A VM of the session is lease `v`'s exactly if it is the one its entry names. -/
theorem Finds.ref_iff {s : Session} {v id : Int} (hf : Finds s v) (hid : id ∈ vmIds s) :
    (Quint.Map.get s.vms id).ref = v ↔ id = vmIdOf s v := by
  refine ⟨hf.unique id hid, fun e => ?_⟩
  rcases hf.entries.cases v with h | ⟨_, h⟩
  · have := ((mem_vmIds_iff _ _).mp hid).2.1; omega
  · rw [e]; exact h

/-! ## The invariant, fact by fact -/

/-- `inv_HostSession` at view `v`, as named facts. -/
structure InvL (st : SessionState) (job : JobRequestsState) (v : Int) : Prop where
  nextIdNonneg : 0 ≤ st.s.nextId
  finds : Finds st.s v
  asked : v ∈ job.asked ↔ 0 ≤ vmIdOf st.s v
  gaveUp : v ∈ st.gaveUp → («host_session::vmOfLease» st.s v).lease ≠ .LPending
  lost : st.s.lostReported = true ↔ st.s.ending = .Lost
  closed : st.s.closed = true → st.chanClosed = true
  peerClosed : st.s.peerClosed = true → st.chanClosed = true
  rejected : st.s.rejected ≠ [] → st.chanClosed = true
  pendingOk : ∀ req ∈ st.s.pending, reqId req ∈ vmIds st.s
  rejectedOk : ∀ req ∈ st.s.rejected, reqId req ∈ vmIds st.s
  own : ∀ m ∈ st.own, m = .SSettle

theorem reqOk_eq (s : Session) (req : Req) :
    «by_lease::reqOk» s req = Quint.Set.mem (reqId req) (vmIds s) := by
  cases req <;> rfl

theorem invL_iff (st : SessionState) (job : JobRequestsState) (pool process wire) (v : Int) :
    invL st job pool process wire v = true ↔ InvL st job v := by
  unfold «by_lease::inv_HostSession»
  simp only [Bool.and_eq_true, decide_eq_true_eq, ge_iff_le, Quint.Set.forall_eq_true, «host_session::vmOf»,
    Bool.or_eq_true, Bool.not_eq_true', decide_eq_false_iff_not, beq_iff_eq, Quint.Set.mem_eq_decide,
    decide_eq_decide, Quint.List.foldl_and, List.all_eq_true, Bool.true_and, reqOk_eq, ne_eq, Quint.Map.mem_keys]
  constructor
  · rintro ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩, h6⟩, h7⟩, h8⟩, h9⟩, h10⟩, h11⟩, h12⟩, h13⟩
    exact {
      nextIdNonneg := h1
      finds := ⟨fun r hr => ⟨(h4 r hr).1, of_decide_eq_true (h4 r hr).2⟩, h2, fun w hw he => (h5 w hw).resolve_left fun hf => absurd he (of_decide_eq_false hf)⟩
      asked := h3
      gaveUp := fun h => h6.resolve_left (not_not_intro h)
      lost := ⟨fun h => of_decide_eq_true (h7 ▸ h), fun h => h7.trans (decide_eq_true h)⟩
      closed := fun h => h8.resolve_left (by rw [h]; decide)
      peerClosed := fun h => h9.resolve_left (by rw [h]; decide)
      rejected := fun h => h10.resolve_left (not_not_intro h)
      pendingOk := h11
      rejectedOk := h12
      own := h13 }
  · intro h
    refine ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨h.nextIdNonneg, h.finds.refs⟩, h.asked⟩, fun r hr => ⟨(h.finds.entries r hr).1, decide_eq_true (h.finds.entries r hr).2⟩⟩, ?_⟩, ?_⟩,
      Bool.eq_iff_iff.mpr (h.lost.trans decide_eq_true_iff.symm)⟩, ?_⟩, ?_⟩, ?_⟩, h.pendingOk⟩,
      h.rejectedOk⟩, h.own⟩
    · intro w hw
      by_cases he : (Quint.Map.get st.s.vms w).ref = v
      · exact .inr (h.finds.unique w hw he)
      · exact .inl (decide_eq_false he)
    · by_cases hg : v ∈ st.gaveUp
      · exact .inr (h.gaveUp hg)
      · exact .inl hg
    · cases hc : st.s.closed
      · exact .inl rfl
      · exact .inr (h.closed hc)
    · cases hc : st.s.peerClosed
      · exact .inl rfl
      · exact .inr (h.peerClosed hc)
    · by_cases hr : st.s.rejected = []
      · exact .inl (not_not_intro hr)
      · exact .inr (h.rejected hr)

/-! ## What lease `v` sees of a step -/

/-- The view's state, of the session `s` with the channel closed or not (`c`), and the leases given up
as in `st`. -/
def A (st : SessionState) (s : Session) (c : Bool) (v : Int) : ByLeaseSessionState :=
  fL { st with s := s, chanClosed := c } v

/-- The contract's step on one message the session tells the job. -/
def tell (v : Int) (a : Rec_k_ok) (m : JMsg) : Rec_k_ok :=
  Quint.List.foldl («by_lease::alpha_sessionToJob» m v) a fun b x =>
    { k := «by_lease_session::send_toJob» b.k x, ok := b.ok && «by_lease_session::may_toJob» b.k x }

/-- What a session posted to the job. -/
def jobsOf (l : List Msg) : List JMsg := l.filterMap fun p => match p with | .ToJob j => some j | .ToSession _ => none

/-- Going from `x` to `y`, the session told the job what takes the view from `x`'s state to `y`'s, every
message allowed. -/
def Told (st : SessionState) (c : Bool) (v : Int) (x y : SS) : Prop :=
  ∃ js, jobsOf y.posts = jobsOf x.posts ++ js ∧
    Quint.List.foldl js ⟨A st x.s c v, true⟩ (tell v) = ⟨A st y.s c v, true⟩

theorem Told.refl (st : SessionState) (c : Bool) (v : Int) (x : SS) : Told st c v x x :=
  ⟨[], by simp, rfl⟩

theorem Told.trans {st : SessionState} {c : Bool} {v : Int} {x y z : SS} (h₁ : Told st c v x y)
    (h₂ : Told st c v y z) : Told st c v x z := by
  obtain ⟨j₁, hp₁, hf₁⟩ := h₁
  obtain ⟨j₂, hp₂, hf₂⟩ := h₂
  refine ⟨j₁ ++ j₂, by rw [hp₂, hp₁, List.append_assoc], ?_⟩
  simp only [Quint.List.foldl, List.foldl_append] at hf₁ hf₂ ⊢
  rw [hf₁, hf₂]

/-- A step that tells the job nothing, and changes nothing the view sees. -/
theorem Told.same {st : SessionState} {c : Bool} {v : Int} {x y : SS} (hp : jobsOf y.posts = jobsOf x.posts)
    (hA : A st y.s c v = A st x.s c v) : Told st c v x y :=
  ⟨[], by rw [hp, List.append_nil], by rw [hA]; rfl⟩

theorem foldl_snoc_filterMap {α β : Type} (f : α → Option β) (l : List α) :
    ∀ acc : List β, List.foldl (fun l p => match f p with | some j => l ++ [j] | none => l) acc l =
      acc ++ l.filterMap f := by
  induction l with
  | nil => intro; simp
  | cons p l ih =>
    intro acc
    simp only [List.foldl, List.filterMap_cons]
    cases h : f p <;> simp [ih]

/-- What a step told the job, read from outside. -/
theorem stepOnWith_toJob (st : SessionState) (r : SS) : (stepOnWith st r).out.toJob = jobsOf r.posts := by
  unfold stepOnWith jobsOf
  simp only [Quint.List.foldl]
  have := foldl_snoc_filterMap (fun p : Msg => match p with | .ToJob j => some j | .ToSession _ => none) r.posts []
  simp only [List.nil_append] at this
  rw [← this]
  congr 1
  funext l p
  cases p <;> rfl

/-! ## What each primitive tells -/

/-- The view's state, field by field. -/
theorem A_def (st : SessionState) (s : Session) (c : Bool) (v : Int) :
    A st s c v =
      { asked := decide (vmIdOf s v ≥ 0), givenUp := Quint.Set.mem v st.gaveUp,
        answered := decide (vmIdOf s v ≥ 0) && decide (( «host_session::vmOfLease» s v).lease ≠ .LPending),
        exitReported := decide (vmIdOf s v ≥ 0) && decide ((«host_session::vmOfLease» s v).exit ≠ .NoExit),
        closed := c, stopped := decide (s.ending = .Stopped), lostReported := s.lostReported } := rfl

theorem vmOfLease_eq (s : Session) (v : Int) (h : 0 ≤ vmIdOf s v) :
    «host_session::vmOfLease» s v = Quint.Map.get s.vms (vmIdOf s v) := by
  unfold «host_session::vmOfLease» «host_session::vmOf»
  dsimp only
  rw [ite_eq_right (by simp only [decide_eq_true_eq]; omega)]

theorem vmOfLease_none (s : Session) (v : Int) (h : vmIdOf s v < 0) :
    «host_session::vmOfLease» s v = «host_session::noVm» := by
  unfold «host_session::vmOfLease»
  dsimp only
  rw [ite_eq_left (by simp only [decide_eq_true_eq]; exact h)]

/-- The view reads the record its lease's entry names, which it ignores if there is none. -/
theorem A_get (st : SessionState) (s : Session) (c : Bool) (v : Int) :
    A st s c v =
      { asked := decide (vmIdOf s v ≥ 0), givenUp := Quint.Set.mem v st.gaveUp,
        answered := decide (vmIdOf s v ≥ 0) && decide ((Quint.Map.get s.vms (vmIdOf s v)).lease ≠ .LPending),
        exitReported := decide (vmIdOf s v ≥ 0) && decide ((Quint.Map.get s.vms (vmIdOf s v)).exit ≠ .NoExit),
        closed := c, stopped := decide (s.ending = .Stopped), lostReported := s.lostReported } := by
  rw [A_def]
  by_cases h : 0 ≤ vmIdOf s v
  · rw [vmOfLease_eq s v h]
  · simp [ge_iff_le, h]

/-- A session with the same VMs finds the same VM of each lease. -/
theorem vmIdOf_vms {s s' : Session} (hv : s'.vms = s.vms) (hn : s'.nextId = s.nextId) (hi : s'.ids = s.ids)
    (r : Int) : vmIdOf s' r = vmIdOf s r :=
  vmIdOf_congr hi (fun _ => by rw [mem_vmIds_iff, mem_vmIds_iff, hv, hn]) r

theorem vmOfLease_vms {s s' : Session} (hv : s'.vms = s.vms) (hn : s'.nextId = s.nextId) (hi : s'.ids = s.ids)
    (r : Int) : «host_session::vmOfLease» s' r = «host_session::vmOfLease» s r := by
  unfold «host_session::vmOfLease» «host_session::vmOf»
  rw [vmIdOf_vms hv hn hi, hv]

/-- What the view sees of the session: its lease's VM, its lease and exit, and how the host ends. -/
theorem A_congr {st : SessionState} {s s' : Session} {c : Bool} {v : Int} (hid : vmIdOf s' v = vmIdOf s v)
    (hvm : 0 ≤ vmIdOf s v → (Quint.Map.get s'.vms (vmIdOf s v)).lease = (Quint.Map.get s.vms (vmIdOf s v)).lease ∧
      (Quint.Map.get s'.vms (vmIdOf s v)).exit = (Quint.Map.get s.vms (vmIdOf s v)).exit)
    (he : s'.ending = s.ending) (hl : s'.lostReported = s.lostReported) : A st s' c v = A st s c v := by
  rw [A_def, A_def, he, hl]
  by_cases h : 0 ≤ vmIdOf s v
  · rw [vmOfLease_eq s' v (hid ▸ h), vmOfLease_eq s v h, hid, (hvm h).1, (hvm h).2]
  · rw [vmOfLease_none s' v (by omega), vmOfLease_none s v (by omega), hid]

/-- The view reads of the session's state only its VMs, its channel, and the leases given up. -/
theorem A_gaveUp {st st' : SessionState} {s : Session} {c : Bool} {v : Int} (h : st'.gaveUp = st.gaveUp) :
    A st' s c v = A st s c v := by
  rw [A_def, A_def, h]

/-- The contract's step on one thing told to the view. -/
def step1 (b : Rec_k_ok) (x : JobTold) : Rec_k_ok :=
  { k := «by_lease_session::send_toJob» b.k x, ok := b.ok && «by_lease_session::may_toJob» b.k x }

theorem tell_eq (v : Int) (a : Rec_k_ok) (m : JMsg) :
    tell v a m = Quint.List.foldl («by_lease::alpha_sessionToJob» m v) a step1 := rfl

/-- What a message about lease `r` tells view `v`. -/
def about (r : Int) (x : JobTold) (v : Int) : List JobTold :=
  if decide (r < 0) = true then [.ToldOther] else if decide (r = v) = true then [x] else []

theorem about_self {x : JobTold} {v : Int} (h : 0 ≤ v) : about v x v = [x] := by
  unfold about; rw [ite_eq_right (by simp only [decide_eq_true_eq]; omega), ite_eq_left (decide_eq_true rfl)]

theorem about_other {r : Int} {x : JobTold} {v : Int} (h0 : 0 ≤ r) (hv : r ≠ v) : about r x v = [] := by
  unfold about
  rw [ite_eq_right (by simp only [decide_eq_true_eq]; omega), ite_eq_right (by simp only [decide_eq_true_eq]; exact hv)]

theorem alpha_exited (e : Rec_id_reason) (v : Int) :
    «by_lease::alpha_sessionToJob» (.JExited e) v = about e.id (.ToldExited e.reason) v := rfl

theorem alpha_leased (r v : Int) : «by_lease::alpha_sessionToJob» (.JLeased r) v = about r .ToldLeased v := rfl

theorem alpha_failed (f : Rec_failure_id) (v : Int) :
    «by_lease::alpha_sessionToJob» (.JLeaseFailed f) v = about f.id (.ToldFailed f.failure) v := rfl

theorem alpha_lost (v : Int) : «by_lease::alpha_sessionToJob» .JHostLost v = [.ToldLost] := rfl

theorem jobsOf_post (l : List Msg) (j : JMsg) : jobsOf (l ++ [.ToJob j]) = jobsOf l ++ [j] := by
  simp [jobsOf]

/-- The VM of lease `v`, if any, is not one of another lease. -/
theorem ne_vmIdOf {s : Session} {v id : Int} (he : Entries s) (hv : (Quint.Map.get s.vms id).ref ≠ v)
    (h : 0 ≤ vmIdOf s v) : id ≠ vmIdOf s v := by
  intro e
  rcases he.cases v with h1 | ⟨_, h2⟩
  · omega
  · exact hv (e ▸ h2)

/-- Ending VM `id`, and telling the job: its lease's view sees its VM's end. -/
theorem told_markExited (st : SessionState) (c : Bool) (v : Int) (x : SS) (id : Int) (r : Reason)
    (hf : Finds x.s v) :
    Told st c v x («host_session::markExited» x id r true) := by
  unfold «host_session::markExited»
  split
  · exact Told.refl _ _ _ _
  rename_i hg
  have hg' := Bool.or_eq_false_iff.mp (Bool.eq_false_iff.mpr hg)
  have hid : id ∈ vmIds x.s := by simpa using hg'.1
  have hne : (Quint.Map.get x.s.vms id).exit = .NoExit := Classical.not_not.mp (of_decide_eq_false hg'.2)
  simp only [↓reduceIte, «host_session::vmOf»]
  -- The session after: VM `id` ended, the rest as it was.
  let y := «host_session::post» («host_session::updVm» x id fun x_1 => { x_1 with exit := .Ended r })
    (.ToJob (.JExited { id := (Quint.Map.get x.s.vms id).ref, reason := r }))
  have hsk : Skel y.s x.s := skel_updVm _ _ _ (mem_vmIds hid) (fun _ => rfl) (fun _ => rfl)
  have hidv : vmIdOf y.s v = vmIdOf x.s v := hsk.vmIdOf v
  have hget : ∀ k, Quint.Map.get y.s.vms k =
      if id = k then { Quint.Map.get x.s.vms id with exit := .Ended r } else Quint.Map.get x.s.vms k :=
    fun k => Quint.Map.get_setBy _ _ _ _
  refine ⟨[.JExited { id := (Quint.Map.get x.s.vms id).ref, reason := r }], jobsOf_post _ _, ?_⟩
  show Quint.List.foldl _ _ (tell v) = { k := A st y.s c v, ok := true }
  simp only [Quint.List.foldl, List.foldl, tell_eq, alpha_exited]
  have h0 := hf.refs id hid
  by_cases hv : (Quint.Map.get x.s.vms id).ref = v
  · -- The view's VM: its end was not told before, and is now.
    have hx : vmIdOf x.s v = id := (hf.unique id hid hv).symm
    have hx0 : 0 ≤ vmIdOf x.s v := by rw [hx]; exact ((mem_vmIds_iff _ _).mp hid).2.1
    rw [hv, about_self (hv ▸ h0)]
    rw [A_def, A_def, vmOfLease_eq y.s v (by rw [hidv]; exact hx0), vmOfLease_eq x.s v hx0, hidv, hx, hget,
      ite_eq_left rfl]
    simp [List.foldl, step1, «by_lease_session::may_toJob», «by_lease_session::send_toJob», hne, hx ▸ hx0]
    exact ⟨rfl, .rfl⟩
  · -- Another lease's VM: nothing to the view, and its VM as it was.
    rw [about_other h0 hv]
    simp only [List.foldl]
    rw [A_congr (st := st) (c := c) hidv (fun h => by rw [hget, ite_eq_right (ne_vmIdOf hf.entries hv h)]; exact ⟨rfl, rfl⟩) rfl rfl]

/-- Answering the lease of VM `id`, pending, and telling the job: its lease's view sees it answered, as
`X` tells it, if the contract allows. -/
theorem told_answer (st : SessionState) (c : Bool) (v : Int) (x : SS) (id : Int) (L : LeaseState) (j : JMsg)
    (X : JobTold) (hf : Finds x.s v) (hid : id ∈ vmIds x.s)
    (hL : L ≠ .LPending)
    (hα : «by_lease::alpha_sessionToJob» j v = about (Quint.Map.get x.s.vms id).ref X v)
    (hsend : ∀ k, «by_lease_session::send_toJob» k X = { k with answered := true })
    (hmay : (Quint.Map.get x.s.vms id).ref = v → «by_lease_session::may_toJob» (A st x.s c v) X = true) :
    Told st c v x («host_session::post» («host_session::updVm» x id fun y => { y with lease := L }) (.ToJob j)) := by
  let y := «host_session::post» («host_session::updVm» x id fun y => { y with lease := L }) (.ToJob j)
  have hsk : Skel y.s x.s := skel_updVm _ _ _ (mem_vmIds hid) (fun _ => rfl) (fun _ => rfl)
  have hidv : vmIdOf y.s v = vmIdOf x.s v := hsk.vmIdOf v
  have hget : ∀ k, Quint.Map.get y.s.vms k =
      if id = k then { Quint.Map.get x.s.vms id with lease := L } else Quint.Map.get x.s.vms k :=
    fun k => Quint.Map.get_setBy _ _ _ _
  refine ⟨[j], jobsOf_post _ _, ?_⟩
  show Quint.List.foldl _ _ (tell v) = { k := A st y.s c v, ok := true }
  simp only [Quint.List.foldl, List.foldl, tell_eq, hα]
  have h0 := hf.refs id hid
  by_cases hv : (Quint.Map.get x.s.vms id).ref = v
  · -- The view's lease: not answered before, and now.
    have hx : vmIdOf x.s v = id := (hf.unique id hid hv).symm
    have hx0 : 0 ≤ vmIdOf x.s v := by rw [hx]; exact ((mem_vmIds_iff _ _).mp hid).2.1
    have hm := hmay hv
    rw [hv, about_self (hv ▸ h0)]
    simp only [List.foldl, step1, hm, hsend, Bool.true_and]
    rw [A_def, A_def, vmOfLease_eq y.s v (by rw [hidv]; exact hx0), vmOfLease_eq x.s v hx0, hidv, hx, hget,
      ite_eq_left rfl]
    simp [hL, hx ▸ hx0]
    exact ⟨rfl, .rfl⟩
  · -- Another lease's: nothing to the view, and its VM as it was.
    rw [about_other h0 hv]
    simp only [List.foldl]
    rw [A_congr (st := st) (c := c) hidv (fun h => by rw [hget, ite_eq_right (ne_vmIdOf hf.entries hv h)]; exact ⟨rfl, rfl⟩) rfl rfl]

/-- Reporting the host lost, once the channel closed: every view sees it, as it was not told before, and
the host was not stopped. -/
theorem told_reportLost (st : SessionState) (v : Int) (x : SS) :
    Told st true v x («host_session::reportLost» x) := by
  unfold «host_session::reportLost»
  split
  · exact Told.refl _ _ _ _
  rename_i hg
  have hg' := Bool.or_eq_false_iff.mp (Bool.eq_false_iff.mpr hg)
  have hl : x.s.lostReported = false := hg'.1
  have he : x.s.ending = .Lost := Classical.not_not.mp (of_decide_eq_false hg'.2)
  let y := «host_session::post» { x with s := { x.s with lostReported := true } } (.ToJob .JHostLost)
  show Told st true v x y
  refine ⟨[.JHostLost], jobsOf_post _ _, ?_⟩
  show Quint.List.foldl _ _ (tell v) = { k := A st y.s true v, ok := true }
  simp only [Quint.List.foldl, List.foldl, tell_eq, alpha_lost, step1]
  have hidv : vmIdOf y.s v = vmIdOf x.s v := vmIdOf_vms rfl rfl rfl v
  have hvm : «host_session::vmOfLease» y.s v = «host_session::vmOfLease» x.s v := vmOfLease_vms rfl rfl rfl v
  have hyl : y.s.lostReported = true := rfl
  have hye : y.s.ending = x.s.ending := rfl
  rw [A_def, A_def, hidv, hvm, hyl, hye]
  simp [«by_lease_session::may_toJob», «by_lease_session::send_toJob», hl, he]

/-! ## Settling the requests that failed -/

/-- How a lease fails, and a VM ends, as the channel closed: stopped, or lost. -/
def failureOf (s : Session) : Failure :=
  if decide ((if decide (s.ending = .Stopped) = true then Reason.Disposed else .HostLost) = .HostLost) = true then
    .FLost else .FStopped

def reasonOf (s : Session) : Reason := if decide (s.ending = .Stopped) = true then .Disposed else .HostLost

/-- `settle`'s step: a failed request's handler, run on the VM it is about, and told in the batch. -/
def settleStep (x : SS) (acc : Rec_rejections_st) (req : Req) : Rec_rejections_st :=
  match req with
  | .LeaseReq id =>
    if decide ((«host_session::vmOf» acc.st.s id).lease = .LPending) = true then
      { rejections := acc.rejections ++ [.RFailed { failure := failureOf x.s, id := («host_session::vmOf» acc.st.s id).ref }],
        st := «host_session::updVm» acc.st id fun y => { y with lease := .LFailed (failureOf x.s) } }
    else acc
  | .DisposeReq id =>
    if decide ((«host_session::vmOf» acc.st.s id).exit = .NoExit) = true then
      { rejections := acc.rejections ++ [.RExited { id := («host_session::vmOf» acc.st.s id).ref, reason := reasonOf x.s }],
        st := «host_session::markExited» acc.st id (reasonOf x.s) false }
    else acc

def settleStart (x : SS) : Rec_rejections_st := { rejections := [], st := { x with s := { x.s with rejected := [] } } }

theorem sSettle_eq (x : SS) :
    «host_session::sSettle» x =
      if decide (Quint.List.length (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)).rejections > 0) = true then
        «host_session::post» (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)).st
          (.ToJob (.JRejected (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)).rejections))
      else (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)).st := by
  unfold «host_session::sSettle» «host_session::closedExit»
  rfl

/-- What a batch tells view `v`: the failures of its lease, and the ends of its VM. -/
def mineStep (v : Int) (acc : LeaseRejections) (x : Rejection) : LeaseRejections :=
  match x with
  | .RFailed f => if decide (f.id = v) = true then { exits := acc.exits, leases := acc.leases ++ [f.failure] } else acc
  | .RExited e => if decide (e.id = v) = true then { exits := acc.exits ++ [e.reason], leases := acc.leases } else acc

def mine (v : Int) (l : List Rejection) : LeaseRejections := Quint.List.foldl l { exits := [], leases := [] } (mineStep v)

theorem alpha_rejected (l : List Rejection) (v : Int) :
    «by_lease::alpha_sessionToJob» (.JRejected l) v =
      if «messages::anyNegative» l = true then [.ToldOther]
      else if decide (Quint.List.length (mine v l).leases + Quint.List.length (mine v l).exits = 0) = true then []
      else [.ToldRejected (mine v l)] := by
  unfold «by_lease::alpha_sessionToJob»
  rfl

theorem mine_snoc (v : Int) (l : List Rejection) (e : Rejection) : mine v (l ++ [e]) = mineStep v (mine v l) e := by
  simp [mine, Quint.List.foldl, List.foldl_append]

theorem anyNegative_false (l : List Rejection) (h : ∀ e ∈ l, 0 ≤ «messages::rejectionRef» e) :
    «messages::anyNegative» l = false := by
  unfold «messages::anyNegative»
  rw [Quint.List.foldl_or]
  simp only [Bool.false_or, List.any_eq_false, decide_eq_true_eq]
  exact fun e he => by have := h e he; omega

/-- Ending VM `id`, of the session, not yet ended, without telling the job: its exit set. -/
theorem markExited_silent (x : SS) (id : Int) (r : Reason) (hid : id ∈ vmIds x.s)
    (hne : (Quint.Map.get x.s.vms id).exit = .NoExit) :
    «host_session::markExited» x id r false = «host_session::updVm» x id fun y => { y with exit := .Ended r } := by
  unfold «host_session::markExited»
  rw [ite_eq_right (by simp [«host_session::vmOf», hne]; exact (mem_vmIds_iff _ _).mp hid)]
  rfl

/-- What `settle`'s fold keeps: the skeleton, how the host ends, what was told, and each failure's lease one
there could be. -/
structure SettleKeeps (x : SS) (acc : Rec_rejections_st) : Prop where
  skel : Skel acc.st.s { x.s with rejected := [] }
  ending : acc.st.s.ending = x.s.ending
  lost : acc.st.s.lostReported = x.s.lostReported
  posts : jobsOf acc.st.posts = jobsOf x.posts
  refs : ∀ e ∈ acc.rejections, 0 ≤ «messages::rejectionRef» e

/-- A failed request's handler, on the record of the VM it is about and the part of the batch of view `v`. -/
def settleLocal (x : SS) (b : SVm × LeaseRejections) (req : Req) : SVm × LeaseRejections :=
  match req with
  | .LeaseReq _ =>
    if b.1.lease = .LPending then ({ b.1 with lease := .LFailed (failureOf x.s) }, { b.2 with leases := b.2.leases ++ [failureOf x.s] })
    else b
  | .DisposeReq _ =>
    if b.1.exit = .NoExit then ({ b.1 with exit := .Ended (reasonOf x.s) }, { b.2 with exits := b.2.exits ++ [reasonOf x.s] })
    else b

/-- `settle`'s step, as view `v` sees it: the record of its VM and its part of the batch change only by a
request about its VM, as `settleLocal` says. -/
theorem settleStep_view (x : SS) (v : Int) (acc : Rec_rejections_st) (req : Req) (hf : Finds x.s v)
    (hreq : reqId req ∈ vmIds x.s) (h : SettleKeeps x acc) :
    SettleKeeps x (settleStep x acc req) ∧
      (Quint.Map.get (settleStep x acc req).st.s.vms (vmIdOf x.s v), mine v (settleStep x acc req).rejections) =
        if decide (reqId req = vmIdOf x.s v) then
          settleLocal x (Quint.Map.get acc.st.s.vms (vmIdOf x.s v), mine v acc.rejections) req
        else (Quint.Map.get acc.st.s.vms (vmIdOf x.s v), mine v acc.rejections) := by
  have hk : reqId req ∈ acc.st.s.vms := (h.skel.keys _).mpr (mem_vmIds hreq)
  have href : (Quint.Map.get acc.st.s.vms (reqId req)).ref = (Quint.Map.get x.s.vms (reqId req)).ref := h.skel.ref _
  have hiff := hf.ref_iff hreq
  -- Updating the request's VM by `g`, and telling it: the view's record and part as `settleLocal` says.
  have hupd : ∀ (g : SVm → SVm) (e : Rejection), (∀ y, (g y).ref = y.ref) → (∀ y, (g y).disposing = y.disposing) →
      «messages::rejectionRef» e = (Quint.Map.get acc.st.s.vms (reqId req)).ref →
      SettleKeeps x { rejections := acc.rejections ++ [e], st := «host_session::updVm» acc.st (reqId req) g } ∧
      (Quint.Map.get (Quint.Map.setBy acc.st.s.vms (reqId req) g) (vmIdOf x.s v), mine v (acc.rejections ++ [e])) =
        if decide (reqId req = vmIdOf x.s v) then (g (Quint.Map.get acc.st.s.vms (reqId req)), mineStep v (mine v acc.rejections) e)
        else (Quint.Map.get acc.st.s.vms (vmIdOf x.s v), mine v acc.rejections) := by
    intro g e hgr hgd he
    refine ⟨⟨(skel_updVm _ _ _ hk hgd hgr).trans h.skel, h.ending, h.lost, h.posts, fun e' he' => ?_⟩, ?_⟩
    · rcases List.mem_append.mp he' with he' | he'
      · exact h.refs e' he'
      · rw [List.mem_singleton.mp he', he, href]; exact hf.refs _ hreq
    · rw [Quint.Map.get_setBy, mine_snoc]
      by_cases e' : reqId req = vmIdOf x.s v
      · rw [ite_eq_left e', ite_eq_left (decide_eq_true e')]
      · rw [ite_eq_right e', ite_eq_right (by simpa using e')]
        congr 1
        cases e <;> simp only [mineStep] <;> rw [ite_eq_right] <;> simp only [decide_eq_true_eq] <;>
          (intro h'; apply e'; rw [← hiff, ← href, ← h']; exact he.symm)
  cases req with
  | LeaseReq id =>
    simp only [reqId] at hk href hiff hupd ⊢
    simp only [settleStep, «host_session::vmOf»]
    split
    · rename_i hp
      obtain ⟨h1, h2⟩ := hupd (fun y => { y with lease := .LFailed (failureOf x.s) })
        (.RFailed { failure := failureOf x.s, id := (Quint.Map.get acc.st.s.vms id).ref }) (fun _ => rfl) (fun _ => rfl) rfl
      refine ⟨h1, h2.trans ?_⟩
      by_cases e' : id = vmIdOf x.s v
      · rw [← e']; simp [settleLocal, of_decide_eq_true hp, mineStep, href.trans (hiff.mpr e')]
      · simp [e']
    · rename_i hp
      refine ⟨h, ?_⟩
      by_cases e' : id = vmIdOf x.s v
      · rw [← e']; simp [settleLocal, show ¬ (Quint.Map.get acc.st.s.vms id).lease = .LPending from fun h => hp (decide_eq_true h)]
      · simp [e']
  | DisposeReq id =>
    simp only [reqId] at hk href hiff hupd ⊢
    simp only [settleStep, «host_session::vmOf»]
    split
    · rename_i hp
      rw [markExited_silent _ _ _ ((h.skel.vmIds id).mpr hreq) (of_decide_eq_true hp)]
      obtain ⟨h1, h2⟩ := hupd (fun y => { y with exit := .Ended (reasonOf x.s) })
        (.RExited { id := (Quint.Map.get acc.st.s.vms id).ref, reason := reasonOf x.s }) (fun _ => rfl) (fun _ => rfl) rfl
      refine ⟨h1, h2.trans ?_⟩
      by_cases e' : id = vmIdOf x.s v
      · rw [← e']; simp [settleLocal, of_decide_eq_true hp, mineStep, href.trans (hiff.mpr e')]
      · simp [e']
    · rename_i hp
      refine ⟨h, ?_⟩
      by_cases e' : id = vmIdOf x.s v
      · rw [← e']; simp [settleLocal, show ¬ (Quint.Map.get acc.st.s.vms id).exit = .NoExit from fun h => hp (decide_eq_true h)]
      · simp [e']

def isLeaseReq (req : Req) : Bool := match req with | .LeaseReq _ => true | .DisposeReq _ => false

/-- The handlers of the failed requests about one VM: its lease fails if one was a lease and it was pending,
its VM ends if one was a disposal and it had not, and each is told once. -/
theorem settleLocal_fold (x : SS) (l : List Req) : ∀ (vm : SVm) (m : LeaseRejections),
    l.foldl (settleLocal x) (vm, m) =
      ({ vm with lease := if l.any isLeaseReq ∧ vm.lease = .LPending then .LFailed (failureOf x.s) else vm.lease,
                 exit := if l.any (!isLeaseReq ·) ∧ vm.exit = .NoExit then .Ended (reasonOf x.s) else vm.exit },
       { leases := m.leases ++ (if l.any isLeaseReq ∧ vm.lease = .LPending then [failureOf x.s] else []),
         exits := m.exits ++ (if l.any (!isLeaseReq ·) ∧ vm.exit = .NoExit then [reasonOf x.s] else []) }) := by
  induction l with
  | nil => intro vm m; simp
  | cons r l ih =>
    intro vm m
    rw [List.foldl_cons]
    cases r <;> simp only [settleLocal] <;> split <;> rw [ih] <;> simp_all [isLeaseReq]

/-- `settle`'s fold, as view `v` sees it: what it keeps, and its VM's record and its part of the batch, from
whether a lease (`L`), and a disposal (`D`), of its VM failed. -/
theorem settle_fold (x : SS) (v : Int) (hf : Finds x.s v) (hrej : ∀ req ∈ x.s.rejected, reqId req ∈ vmIds x.s) :
    SettleKeeps x (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)) ∧
    ∃ L D : Bool, (¬ 0 ≤ vmIdOf x.s v → L = false ∧ D = false) ∧
      Quint.Map.get (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)).st.s.vms (vmIdOf x.s v) =
        { Quint.Map.get x.s.vms (vmIdOf x.s v) with
          lease := if L = true ∧ (Quint.Map.get x.s.vms (vmIdOf x.s v)).lease = .LPending then .LFailed (failureOf x.s)
            else (Quint.Map.get x.s.vms (vmIdOf x.s v)).lease,
          exit := if D = true ∧ (Quint.Map.get x.s.vms (vmIdOf x.s v)).exit = .NoExit then .Ended (reasonOf x.s)
            else (Quint.Map.get x.s.vms (vmIdOf x.s v)).exit } ∧
      mine v (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)).rejections =
        { leases := [] ++ (if L = true ∧ (Quint.Map.get x.s.vms (vmIdOf x.s v)).lease = .LPending then [failureOf x.s] else []),
          exits := [] ++ (if D = true ∧ (Quint.Map.get x.s.vms (vmIdOf x.s v)).exit = .NoExit then [reasonOf x.s] else []) } := by
  have h0 : SettleKeeps x (settleStart x) := ⟨Skel.rfl' _, rfl, rfl, rfl, fun _ h => absurd h List.not_mem_nil⟩
  refine ⟨foldl_induction (P := SettleKeeps x) h0 fun acc req hreq h => (settleStep_view x v acc req hf (hrej req hreq) h).1, ?_⟩
  have hV := Quint.List.foldl_view
    (π := fun acc : Rec_rejections_st => (Quint.Map.get acc.st.s.vms (vmIdOf x.s v), mine v acc.rejections))
    (g := settleLocal x) (I := SettleKeeps x) (fun req => decide (reqId req = vmIdOf x.s v)) x.s.rejected
    (fun acc req hreq h => (settleStep_view x v acc req hf (hrej req hreq) h).1)
    (fun acc req hreq h => (settleStep_view x v acc req hf (hrej req hreq) h).2) (settleStart x) h0
  rw [show (Quint.Map.get (settleStart x).st.s.vms (vmIdOf x.s v), mine v (settleStart x).rejections) =
    (Quint.Map.get x.s.vms (vmIdOf x.s v), ⟨[], []⟩) from rfl, settleLocal_fold] at hV
  obtain ⟨hvm, hm⟩ := Prod.mk.inj hV
  refine ⟨_, _, fun hi => ?_, hvm, hm⟩
  -- No request is about a VM the view hasn't.
  have : (x.s.rejected.filter fun req => decide (reqId req = vmIdOf x.s v)) = [] := List.filter_eq_nil_iff.mpr fun req hr he => by
    have := ((mem_vmIds_iff _ _).mp (hrej req hr)).2.1; simp at he; omega
  rw [this]; exact ⟨rfl, rfl⟩

/-- `settle`: the batch tells each view the failure of its lease, and its VM's end, if it was among the
requests that failed, and only once the channel closed. -/
theorem told_sSettle (st : SessionState) (c : Bool) (v : Int) (x : SS)
    (hf : Finds x.s v)
    (hrej : ∀ req ∈ x.s.rejected, reqId req ∈ vmIds x.s) (hc : x.s.rejected ≠ [] → c = true)
    (hg : Quint.Set.mem v st.gaveUp = true → («host_session::vmOfLease» x.s v).lease ≠ .LPending) :
    Told st c v x («host_session::sSettle» x) := by
  obtain ⟨hK, L, D, hnone, hvm, hm⟩ := settle_fold x v hf hrej
  obtain ⟨i, hi_eq⟩ : ∃ i, i = vmIdOf x.s v := ⟨_, rfl⟩
  rw [← hi_eq] at hnone hvm hm
  rw [sSettle_eq]
  generalize hd : Quint.List.foldl x.s.rejected (settleStart x) (settleStep x) = d at hK hvm hm ⊢
  have hidv : vmIdOf d.st.s v = i := ((hK.skel.vmIdOf v).trans (vmIdOf_vms rfl rfl rfl v)).trans hi_eq.symm
  split
  · -- Told in one batch: the channel closed, as requests failed.
    rename_i hlen
    have hne : x.s.rejected ≠ [] := fun h => by
      rw [← hd, h] at hlen; simp [Quint.List.foldl, settleStart, Quint.List.length_eq] at hlen
    have hct := hc hne
    refine ⟨[.JRejected d.rejections], by rw [«host_session::post», jobsOf_post, hK.posts], ?_⟩
    show Quint.List.foldl _ _ (tell v) = { k := A st d.st.s c v, ok := true }
    rw [A_get, A_get, hidv, ← hi_eq, hvm, hK.ending, hK.lost]
    simp only [Quint.List.foldl, List.foldl, tell_eq, alpha_rejected, anyNegative_false _ hK.refs, Bool.false_eq_true,
      ↓reduceIte, hm]
    have hgv : (Quint.Map.get x.s.vms i).lease = .LPending → 0 ≤ i → v ∉ st.gaveUp :=
      fun hlp hw0 h => hg (by simp [h]) (by rw [hi_eq] at hw0 hlp; rw [vmOfLease_eq _ _ hw0]; exact hlp)
    by_cases hi : 0 ≤ i
    · have hgv' : L = true ∧ (Quint.Map.get x.s.vms i).lease = .LPending → v ∉ st.gaveUp := fun h => hgv h.2 hi
      by_cases hl : L = true ∧ (Quint.Map.get x.s.vms i).lease = .LPending <;>
        by_cases he : D = true ∧ (Quint.Map.get x.s.vms i).exit = .NoExit <;>
        simp [hl, he, hi, hct, hgv', List.foldl, step1, «by_lease_session::may_toJob», «by_lease_session::send_toJob»,
          «by_lease_session::closedFailure», «by_lease_session::closedReason», «by_lease_session::answerable»,
          failureOf, reasonOf, Quint.List.length_eq]
    · obtain ⟨h1, h2⟩ := hnone hi
      simp [h1, h2, hi, Quint.List.length_eq]
  · -- Nothing told: no request failed.
    rename_i hlen
    have hnil : d.rejections = [] := by
      simp only [Quint.List.length_eq, gt_iff_lt, decide_eq_true_eq, Int.natCast_pos, Nat.pos_iff_ne_zero] at hlen
      exact List.eq_nil_of_length_eq_zero (Classical.not_not.mp hlen)
    refine Told.same (by rw [hK.posts]) ?_
    rw [A_get, A_get, hidv, ← hi_eq, hvm, hK.ending, hK.lost]
    have hLD : ¬ (L = true ∧ (Quint.Map.get x.s.vms i).lease = .LPending) ∧
        ¬ (D = true ∧ (Quint.Map.get x.s.vms i).exit = .NoExit) := by
      rw [hnil] at hm; simp [mine, Quint.List.foldl] at hm; exact ⟨fun h => by simp [h] at hm, fun h => by simp [h] at hm⟩
    simp [hLD.1, hLD.2]

/-! ## Ending the host -/

/-- How the host ends, recorded, unless decided before. -/
def recorded (x : SS) (e : Ending) : SS :=
  if decide (x.s.ending = .NoEnding) = true then { x with s := { x.s with ending := e } } else x

theorem end_eq (x : SS) (e : Ending) :
    «host_session::end» x e = «host_session::close» («host_session::reportLost» (recorded x e)) := by
  unfold «host_session::end» recorded; rfl

/-- After recording how the host ends, ending it tells the job the host was lost, at most. -/
theorem told_end (st : SessionState) (v : Int) (x : SS) (e : Ending) :
    Told st true v (recorded x e) («host_session::end» x e) := by
  rw [end_eq]
  refine (told_reportLost st v _).trans (Told.same ?_ ?_)
  · rw [close_eq]; split <;> rfl
  · rw [close_eq]; split
    · rfl
    · exact A_congr (vmIdOf_vms rfl rfl rfl v) (fun _ => ⟨rfl, rfl⟩) rfl rfl

/-- Ending the host changes no VM, and no request. -/
theorem end_shape (x : SS) (e : Ending) :
    («host_session::end» x e).s.vms = x.s.vms ∧ («host_session::end» x e).s.nextId = x.s.nextId ∧
      («host_session::end» x e).s.pending = x.s.pending ∧ («host_session::end» x e).s.rejected = x.s.rejected ∧
      («host_session::end» x e).s.peerClosed = x.s.peerClosed ∧
      («host_session::end» x e).s.ending = (if x.s.ending = .NoEnding then e else x.s.ending) := by
  rw [end_eq, close_eq]
  unfold «host_session::reportLost» recorded
  by_cases h : x.s.ending = .NoEnding <;> simp only [h, decide_true, decide_false, ↓reduceIte, Bool.false_eq_true] <;>
    split <;> split <;> exact ⟨rfl, rfl, rfl, rfl, rfl, rfl⟩

/-- It reports the host lost exactly if that is how it ends. -/
theorem end_lost (x : SS) (e : Ending) (h : x.s.lostReported = true ↔ x.s.ending = .Lost) :
    («host_session::end» x e).s.lostReported = true ↔ («host_session::end» x e).s.ending = .Lost := by
  rw [end_eq, close_eq]
  unfold «host_session::reportLost» recorded
  by_cases he : x.s.ending = .NoEnding <;> simp only [he, decide_true, decide_false, ↓reduceIte, Bool.false_eq_true] <;>
    split <;> rename_i hr <;> split <;> simp_all

/-- Ending the host, failing every request waiting, and sending a request keep each lease's entry. -/
theorem end_ids (x : SS) (e : Ending) : («host_session::end» x e).s.ids = x.s.ids := (end_s x e).1.ids

theorem stopPeer_ids (z : SS) : («host_session::stopPeer» z).s.ids = z.s.ids := by
  rw [stopPeer_eq]; split <;> rfl

theorem request_ids (p : SS) (req : Req) (m : C2H) : («host_session::request» p req m).s.ids = p.s.ids := by
  rw [request_eq]
  split
  · rw [reject_eq]
  · rw [send_eq]; split
    · rw [close_eq]; split <;> exact stopPeer_ids _
    · rfl

/-- The view's state once how the host ends is recorded. -/
theorem A_recorded (st : SessionState) (x : SS) (e : Ending) (c : Bool) (v : Int) :
    A st (recorded x e).s c v =
      { A st x.s c v with stopped := decide ((if x.s.ending = .NoEnding then e else x.s.ending) = .Stopped) } := by
  unfold recorded
  by_cases h : x.s.ending = .NoEnding
  · rw [ite_eq_left (decide_eq_true h), ite_eq_left h]
    rfl
  · rw [ite_eq_right (by simpa using h), ite_eq_right h]
    rfl

/-- A step that keeps the session's VMs and requests: the invariant, from how it ends, its channel, and
what it posts to itself. -/
theorem InvL.sameVms {st st' : SessionState} {job job' : JobRequestsState} {v : Int} (hv : InvL st job v)
    (hvms : st'.s.vms = st.s.vms) (hn : st'.s.nextId = st.s.nextId) (hi : st'.s.ids = st.s.ids)
    (hp : st'.s.pending = st.s.pending)
    (hrj : st'.s.rejected = st.s.rejected) (hg : st'.gaveUp = st.gaveUp) (hjob : job'.asked = job.asked)
    (hl : st'.s.lostReported = true ↔ st'.s.ending = .Lost) (hcl : st'.s.closed = true → st'.chanClosed = true)
    (hpc : st'.s.peerClosed = true → st'.chanClosed = true) (hrc : st'.s.rejected ≠ [] → st'.chanClosed = true)
    (ho : ∀ m ∈ st'.own, m = .SSettle) : InvL st' job' v := by
  have hs : SameVms st'.s st.s := ⟨fun w => by rw [mem_vmIds_iff, mem_vmIds_iff, hvms, hn], fun w => by rw [hvms], hi⟩
  exact {
    nextIdNonneg := hn ▸ hv.nextIdNonneg
    finds := hv.finds.congr hs
    asked := by rw [hjob, hs.vmIdOf]; exact hv.asked
    gaveUp := fun h => by rw [vmOfLease_vms hvms hn hi]; rw [hg] at h; exact hv.gaveUp h
    lost := hl
    closed := hcl
    peerClosed := hpc
    rejected := hrc
    pendingOk := fun req hr => (hs.mem _).mpr (hv.pendingOk req (hp ▸ hr))
    rejectedOk := fun req hr => (hs.mem _).mpr (hv.rejectedOk req (hrj ▸ hr))
    own := ho }

/-! ## The contract's check of a step -/

/-- The contract's step on one request the session sends the host. -/
def hostStep (v : Int) (a : Rec_k_ok) (m : ToHostFrame) : Rec_k_ok :=
  Quint.List.foldl («by_lease::alpha_c2h» m v) a fun b x =>
    { k := «by_lease_session::send_toHost» b.k x, ok := b.ok && «by_lease_session::may_toHost» b.k x }

/-- What a step told, from a state that told nothing yet. -/
theorem Told.fold {st : SessionState} {c : Bool} {v : Int} {x y : SS} (h : Told st c v x y) (hx : jobsOf x.posts = []) :
    Quint.List.foldl (jobsOf y.posts) ⟨A st x.s c v, true⟩ (tell v) = ⟨A st y.s c v, true⟩ := by
  obtain ⟨js, hp, hf⟩ := h
  rw [hp, hx, List.nil_append]; exact hf

/-- The contract's check of a step's output, from the view's state `K1` after reading its input: what it
sent the host, then what it told the job, each allowed, reaching `Kf`. -/
def Check (v : Int) (K1 : ByLeaseSessionState) (res : SessionResult) (Kf : ByLeaseSessionState) : Prop :=
  (Quint.List.foldl res.out.toJob (Quint.List.foldl res.out.toHost (⟨K1, true⟩ : Rec_k_ok) (hostStep v)) (tell v)).ok = true ∧
    decide ((Quint.List.foldl res.out.toJob (Quint.List.foldl res.out.toHost (⟨K1, true⟩ : Rec_k_ok) (hostStep v))
      (tell v)).k = Kf) = true

theorem check_of (v : Int) {K1 K0 Kf : ByLeaseSessionState} {res : SessionResult}
    (hh : Quint.List.foldl res.out.toHost (⟨K1, true⟩ : Rec_k_ok) (hostStep v) = ⟨K0, true⟩)
    (hj : Quint.List.foldl res.out.toJob (⟨K0, true⟩ : Rec_k_ok) (tell v) = ⟨Kf, true⟩) : Check v K1 res Kf := by
  unfold Check; rw [hh, hj]; simp

/-- Sending the end of the stream, if the channel was open: the view sees the channel closed. -/
theorem host_end (v : Int) (K : ByLeaseSessionState) (c : Bool) (hc : K.closed = c) :
    Quint.List.foldl (if c = true then [] else [ToHostFrame.ToHostEnd]) (⟨K, true⟩ : Rec_k_ok) (hostStep v)
      = (⟨{ K with closed := true }, true⟩ : Rec_k_ok) := by
  cases c
  · simp [Quint.List.foldl, hostStep, «by_lease::alpha_c2h», «by_lease_session::send_toHost»,
      «by_lease_session::may_toHost», hc]
  · simp only [ite_true, Quint.List.foldl, List.foldl]
    cases K; simp_all


/-- Ending the host, its stop or its loss recorded first; the view's state after reading the input
(`K1`) is the one of the session with how it ends recorded. -/
theorem end_holds (st : SessionState) (e : Ending) {job job' : JobRequestsState} (v : Int) (hI : InvL st job v)
    (hjob : job'.asked = job.asked) (K1 : ByLeaseSessionState)
    (hK : { K1 with closed := true } = A st (recorded (input st st.s) e).s true v) (hK1 : K1.closed = st.chanClosed) :
    InvL (stepOnWith st («host_session::end» (input st st.s) e)).s job' v ∧
    Check v K1 (stepOnWith st («host_session::end» (input st st.s) e))
      (fL (stepOnWith st («host_session::end» (input st st.s) e)).s v) := by
  obtain ⟨hst, hout⟩ := stepOnWith_silent st st.s _ (silent_end (input st st.s) e)
  have htj := stepOnWith_toJob st («host_session::end» (input st st.s) e)
  obtain ⟨hvms, hnid, hp, hrj, hpc, -⟩ := end_shape (input st st.s) e
  obtain ⟨-, -, hch⟩ := end_s (input st st.s) e
  have hchan : («host_session::end» (input st st.s) e).chanClosed = true := by
    rw [hch]
    show (st.chanClosed || !st.s.closed) = true
    cases hc : st.chanClosed
    · have hsc : st.s.closed = false := Bool.eq_false_iff.mpr fun h => by rw [hI.closed h] at hc; exact absurd hc (by decide)
      rw [hsc]; rfl
    · rfl
  have hclosing : ((«host_session::end» (input st st.s) e).chanClosed && !st.chanClosed) = !st.chanClosed := by
    rw [hchan]; rfl
  rw [hclosing] at hst hout
  have hres : fL (stepOnWith st («host_session::end» (input st st.s) e)).s v =
      A (stepOnWith st («host_session::end» (input st st.s) e)).s («host_session::end» (input st st.s) e).s true v := by
    unfold A; rw [hst]; simp only [hchan]
  have hgu : (stepOnWith st («host_session::end» (input st st.s) e)).s.gaveUp = st.gaveUp := by rw [hst]
  refine ⟨?_, check_of v (K0 := { K1 with closed := true }) ?_ ?_⟩
  · rw [hst]
    exact hI.sameVms hvms hnid (end_ids _ _) hp hrj rfl hjob (end_lost _ _ hI.lost) (fun _ => hchan) (fun _ => hchan)
      (fun _ => hchan) hI.own
  · rw [hout]
    have := host_end v K1 st.chanClosed hK1
    cases hc : st.chanClosed <;> simp only [hc] at this ⊢ <;> exact this
  · rw [hres, htj, hK, A_gaveUp hgu]
    exact (told_end st v (input st st.s) e).fold (by unfold recorded; split <;> rfl)

/-- It reported the host lost exactly if it was lost. -/
theorem InvL.lostEq {st : SessionState} {job : JobRequestsState} {v : Int} (hI : InvL st job v) :
    st.s.lostReported = decide (st.s.ending = .Lost) :=
  Bool.eq_iff_iff.mpr (hI.lost.trans decide_eq_true_iff.symm)

theorem stopped_stop (e : Ending) :
    (decide (e = .Stopped) || !decide (e = .Lost)) = decide ((if e = .NoEnding then Ending.Stopped else e) = .Stopped) := by
  cases e <;> rfl

theorem stopped_lost (e : Ending) :
    decide (e = .Stopped) = decide ((if e = .NoEnding then Ending.Lost else e) = .Stopped) := by
  cases e <;> rfl

/-- Stopping the host: stopped, unless lost first. -/
theorem K_stop {st : SessionState} {job : JobRequestsState} {v : Int} (hI : InvL st job v) :
    { fL st v with stopped := (fL st v).stopped || !(fL st v).lostReported, closed := true } =
      A st (recorded (input st st.s) .Stopped).s true v := by
  rw [A_recorded, show fL st v = A st st.s st.chanClosed v from rfl, A_def, A_def]
  simp only [input, hI.lostEq]
  congr 1
  exact stopped_stop _

/-- Its loss: stopped only if stopped before. -/
theorem K_lost (st : SessionState) (v : Int) :
    { fL st v with closed := true } = A st (recorded (input st st.s) .Lost).s true v := by
  rw [A_recorded, show fL st v = A st st.s st.chanClosed v from rfl, A_def, A_def]
  simp only [input]
  congr 1
  exact stopped_lost _

theorem R_init_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    R_init x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro _ _ _ _ _ _ _ _ _ v _
  unfold R_init
  -- No VM, so no lease's.
  have hnone : vmIdOf «session_component::init».s v = -1 :=
    vmIdOf_of_not_mem (by simp [«session_component::init»])
  simp only [Bool.and_eq_true]
  refine ⟨?_, (invL_iff _ _ _ _ _ _).mpr ?_⟩
  · rw [show fL «session_component::init» v = A «session_component::init» «session_component::init».s false v from rfl,
      A_def, hnone]
    simp [«session_component::init», «by_lease_session::init»]
  · exact {
      nextIdNonneg := Int.le_refl _
      finds := ⟨fun r hr => by simp [«session_component::init»] at hr, fun w hw => by simp [«session_component::init»] at hw,
        fun w hw => by simp [«session_component::init»] at hw⟩
      asked := by rw [hnone]; simp [«job_requests::init»]
      gaveUp := fun h => by simp [«session_component::init»] at h
      lost := by simp [«session_component::init»]
      closed := fun h => absurd h (by decide)
      peerClosed := fun h => absurd h (by decide)
      rejected := fun h => absurd rfl h
      pendingOk := fun _ h => absurd h List.not_mem_nil
      rejectedOk := fun _ h => absurd h List.not_mem_nil
      own := fun _ h => absurd h List.not_mem_nil }

theorem R_pool_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_pool_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_pool x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ m _ _ v hv h0
  have hI := (invL_iff _ _ _ _ _ _).mp (h0 v hv)
  unfold R_pool
  rw [Quint.implies_eq_true]
  intro _
  -- The pool stops the host.
  have hrecv : «session_component::receive_pool» st m = stepOnWith st («host_session::end» (input st st.s) .Stopped) := by
    unfold «session_component::receive_pool»; rw [stepOn_eq st _ (by simp)]; rfl
  simp only []
  rw [hrecv]
  simp only [«by_lease::alpha_pool», Quint.List.foldl, List.foldl, «by_lease_session::receive_pool»,
    «by_lease_session::stop», «by_lease_session::unchanged», Bool.and_eq_true]
  have H := end_holds st .Stopped (job' := job) v hI rfl
      { fL st v with stopped := (fL st v).stopped || !(fL st v).lostReported } (K_stop hI) rfl
  exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩

/-- The host's process exited, or was killed: the host is lost. -/
theorem recv_process_lost (st : SessionState) (m : ProcessEvent) (hm : m ≠ .PStop) :
    «session_component::receive_process» st m = stepOnWith st («host_session::end» (input st st.s) .Lost) := by
  unfold «session_component::receive_process»
  cases m
  · rw [stepOn_eq st _ (by simp)]; rfl
  · rw [stepOn_eq st _ (by simp)]; rfl
  · exact absurd rfl hm

theorem R_process_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_process_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_process x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ _ m _ v hv h0
  have hI := (invL_iff _ _ _ _ _ _).mp (h0 v hv)
  unfold R_process
  rw [Quint.implies_eq_true]
  intro _
  simp only []
  -- The host's process exited, or was killed: the host is lost; or it was stopped.
  cases m with
  | PStop =>
    have hrecv : «session_component::receive_process» st .PStop =
        stepOnWith st («host_session::end» (input st st.s) .Stopped) := by
      unfold «session_component::receive_process»; rw [stepOn_eq st _ (by simp)]; rfl
    rw [hrecv]
    simp only [«by_lease::alpha_exit», Quint.List.foldl, List.foldl, «by_lease_session::receive_process»,
      «by_lease_session::stop», «by_lease_session::unchanged», Bool.and_eq_true, decide_true, ↓reduceIte]
    have H := end_holds st .Stopped (job' := job) v hI rfl
      { fL st v with stopped := (fL st v).stopped || !(fL st v).lostReported } (K_stop hI) rfl
    exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩
  | PExited =>
    rw [recv_process_lost st .PExited (by decide)]
    simp only [«by_lease::alpha_exit», Quint.List.foldl, List.foldl, «by_lease_session::receive_process»,
      «by_lease_session::unchanged», Bool.and_eq_true]
    have H := end_holds st .Lost (job' := job) v hI rfl (fL st v) (K_lost st v) rfl
    exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩
  | PKill =>
    rw [recv_process_lost st .PKill (by decide)]
    simp only [«by_lease::alpha_exit», Quint.List.foldl, List.foldl, «by_lease_session::receive_process»,
      «by_lease_session::unchanged», Bool.and_eq_true]
    have H := end_holds st .Lost (job' := job) v hI rfl (fL st v) (K_lost st v) rfl
    exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩

/-! ## How steps keep the invariant -/

/-- A step that keeps the session's VMs, of the same leases: the invariant, from its lease's state, how
it ends, its channel, its requests, and what it posts to itself. -/
theorem InvL.keepIds {st st' : SessionState} {job job' : JobRequestsState} {v : Int} (hv : InvL st job v)
    (hs : SameVms st'.s st.s) (hn : st.s.nextId ≤ st'.s.nextId) (hjob : job'.asked = job.asked)
    (hg : v ∈ st'.gaveUp → («host_session::vmOfLease» st'.s v).lease ≠ .LPending)
    (hl : st'.s.lostReported = true ↔ st'.s.ending = .Lost) (hcl : st'.s.closed = true → st'.chanClosed = true)
    (hpc : st'.s.peerClosed = true → st'.chanClosed = true) (hrc : st'.s.rejected ≠ [] → st'.chanClosed = true)
    (hpend : ∀ req ∈ st'.s.pending, reqId req ∈ vmIds st'.s) (hrej : ∀ req ∈ st'.s.rejected, reqId req ∈ vmIds st'.s)
    (ho : ∀ m ∈ st'.own, m = .SSettle) : InvL st' job' v := by
  exact {
    nextIdNonneg := Int.le_trans hv.nextIdNonneg hn
    finds := hv.finds.congr hs
    asked := by rw [hjob, hs.vmIdOf]; exact hv.asked
    gaveUp := hg
    lost := hl
    closed := hcl
    peerClosed := hpc
    rejected := hrc
    pendingOk := hpend
    rejectedOk := hrej
    own := ho }

/-- What `settle` leaves: its fold's session, told of or not. -/
theorem sSettle_s (x : SS) :
    («host_session::sSettle» x).s = (Quint.List.foldl x.s.rejected (settleStart x) (settleStep x)).st.s := by
  rw [sSettle_eq]; split <;> rfl

/-! ## Its own steps -/

/-- Reading `settle`: the failed requests told, each to its lease's view. -/
theorem settle_holds (st : SessionState) (rest : List SMsg) {job : JobRequestsState} (v : Int) (hI : InvL st job v)
    (hown : st.own = .SSettle :: rest) :
    InvL (stepOnWith { st with own := rest } («host_session::sSettle» (input { st with own := rest } st.s))).s job v ∧
    Check v (fL st v) (stepOnWith { st with own := rest } («host_session::sSettle» (input { st with own := rest } st.s)))
      (fL (stepOnWith { st with own := rest } («host_session::sSettle» (input { st with own := rest } st.s))).s v) := by
  let x0 := input { st with own := rest } st.s
  have hq := tame_sSettle x0
  obtain ⟨hst, hout⟩ := stepOnWith_tame { st with own := rest } { st.s with rejected := [] } _ _ hq
  have htj := stepOnWith_toJob { st with own := rest } («host_session::sSettle» x0)
  obtain ⟨hP, L, D, -, hvm, -⟩ := settle_fold x0 v hI.finds hI.rejectedOk
  have hss := sSettle_s x0
  have hg := hq.grows
  -- Its VMs: those it had, the failed requests being about some of them.
  have hids : ∀ w, w ∈ vmIds («host_session::sSettle» x0).s ↔ w ∈ vmIds st.s := fun w => by
    rw [mem_vmIds_iff, mem_vmIds_iff, hg.nextId]
    constructor
    · rintro ⟨hk, h0, hlt⟩
      rcases hg.keysNew w hk with hk | ⟨req, hreq, he⟩
      · exact ⟨hk, h0, hlt⟩
      · exact (mem_vmIds_iff _ _).mp (he ▸ hI.rejectedOk req hreq)
    · rintro ⟨hk, h0, hlt⟩
      exact ⟨hg.keysOld w hk, h0, hlt⟩
  have hsv : SameVms («host_session::sSettle» x0).s st.s := ⟨hids, hg.ref, hg.ids⟩
  have hidv : vmIdOf («host_session::sSettle» x0).s v = vmIdOf st.s v := hsv.vmIdOf v
  generalize hres : stepOnWith { st with own := rest } («host_session::sSettle» x0) = res at hst hout htj
  have hgu : res.s.gaveUp = st.gaveUp := by rw [hst]
  have hc : res.s.chanClosed = st.chanClosed := by rw [hst]
  refine ⟨?_, check_of v (K0 := fL st v) (by rw [hout]; rfl) ?_⟩
  · rw [hst]
    refine hI.keepIds hsv (Int.le_of_eq hg.nextId.symm) rfl (fun h => ?_) ?_ ?_ ?_ ?_ ?_ ?_ ?_
    · -- A lease given up was answered, before as after.
      have hb := hI.gaveUp h
      show («host_session::vmOfLease» («host_session::sSettle» x0).s v).lease ≠ .LPending
      by_cases hw : 0 ≤ vmIdOf st.s v
      · rw [vmOfLease_eq _ v (by rw [hidv]; exact hw), hidv, hss]
        rw [vmOfLease_eq _ v hw] at hb
        have hb' : (Quint.Map.get x0.s.vms (vmIdOf x0.s v)).lease ≠ .LPending := hb
        rw [show vmIdOf st.s v = vmIdOf x0.s v from rfl, hvm]; simp [hb']
      · rw [vmOfLease_none _ v (by rw [hidv]; omega)]
        rw [vmOfLease_none _ v (by omega)] at hb
        exact hb
    · show («host_session::sSettle» x0).s.lostReported = true ↔ («host_session::sSettle» x0).s.ending = .Lost
      rw [hss, hP.lost, hP.ending]; exact hI.lost
    · intro h; exact hI.closed (hg.closed ▸ h)
    · intro h; exact hI.peerClosed (hg.peerClosed ▸ h)
    · intro h; exact absurd hg.rejected h
    · intro req hreq
      exact (hids _).mpr (hI.pendingOk req (hg.pending ▸ hreq))
    · intro req hreq; rw [hg.rejected] at hreq; exact absurd hreq List.not_mem_nil
    · intro m hm; exact hI.own m (by rw [hown]; exact List.mem_cons_of_mem _ hm)
  · rw [htj]
    have hT := told_sSettle res.s st.chanClosed v x0 hI.finds hI.rejectedOk hI.rejected
      (fun h => by rw [hgu] at h; exact hI.gaveUp (by simpa using h))
    have hf := hT.fold rfl
    rw [A_gaveUp hgu, show A st x0.s st.chanClosed v = fL st v from rfl] at hf
    rw [hf]
    congr 1
    rw [show fL res.s v = A res.s res.s.s res.s.chanClosed v from rfl, hc, hst]

/-- Ending a VM changes its exit, at most. -/
theorem markExited_s (x : SS) (id : Int) (r : Reason) (b : Bool) :
    («host_session::markExited» x id r b).s = x.s ∨
      («host_session::markExited» x id r b).s = { x.s with vms := Quint.Map.setBy x.s.vms id fun y => { y with exit := .Ended r } } := by
  unfold «host_session::markExited»
  split
  · exact .inl rfl
  · split
    · exact .inr rfl
    · exact .inr rfl

/-- What the close handlers keep: every VM's lease, how the host ends, and what waits. -/
structure KeepsLeases (a b : Session) : Prop where
  lease : ∀ k, (Quint.Map.get a.vms k).lease = (Quint.Map.get b.vms k).lease
  ending : a.ending = b.ending
  lost : a.lostReported = b.lostReported
  pending : a.pending = b.pending
  rejected : a.rejected = b.rejected

theorem keepsLeases_markExited (x : SS) (id : Int) (r : Reason) (b : Bool) :
    KeepsLeases («host_session::markExited» x id r b).s x.s := by
  rcases markExited_s x id r b with h | h <;> rw [h]
  · exact ⟨fun _ => rfl, rfl, rfl, rfl, rfl⟩
  · refine ⟨fun k => ?_, rfl, rfl, rfl, rfl⟩
    show (Quint.Map.get (Quint.Map.setBy x.s.vms id _) k).lease = _
    rw [Quint.Map.get_setBy]; split
    · rename_i e; rw [e]
    · rfl

theorem KeepsLeases.trans {a b c : Session} (h₁ : KeepsLeases a b) (h₂ : KeepsLeases b c) : KeepsLeases a c :=
  ⟨fun k => (h₁.lease k).trans (h₂.lease k), h₁.ending.trans h₂.ending, h₁.lost.trans h₂.lost,
    h₁.pending.trans h₂.pending, h₁.rejected.trans h₂.rejected⟩

theorem jobsOf_session (l : List Msg) (o : List SMsg) : jobsOf (l ++ o.map Msg.ToSession) = jobsOf l := by
  induction o generalizing l with
  | nil => simp
  | cons m o ih => simp [jobsOf] at ih ⊢

/-- Failing every request waiting tells the job nothing, and changes nothing the view sees. -/
theorem told_stopPeer (st : SessionState) (c : Bool) (v : Int) (x : SS) :
    Told st c v x («host_session::stopPeer» x) := by
  rw [stopPeer_eq]
  split
  · exact Told.refl _ _ _ _
  · refine Told.same ?_ (A_congr (vmIdOf_vms rfl rfl rfl v) (fun _ => ⟨rfl, rfl⟩) rfl rfl)
    show jobsOf (if _ then _ else _) = _
    split
    · exact jobsOf_session x.posts [.SSettle]
    · rfl

theorem stopped_lost' (e : Ending) :
    decide ((if decide (e = .NoEnding) = true then Ending.Lost else e) = .Stopped) = decide (e = .Stopped) := by
  cases e <;> rfl

/-- What it posts to itself, `settle` added at most, is `settle`. -/
theorem InvL.ownSettle {st : SessionState} {job : JobRequestsState} {v : Int} (hv : InvL st job v) {o : List SMsg}
    (ho : ∀ m ∈ o, m = .SSettle) : ∀ m ∈ st.own ++ o, m = .SSettle :=
  fun m hm => (List.mem_append.mp hm).elim (hv.own m) (ho m)

/-- Reporting the host lost, and failing every request waiting: the VMs as they were, the host reported
lost if lost, and the requests that waited failed. -/
theorem shut_s (y : SS) :
    («host_session::stopPeer» («host_session::reportLost» y)).s.vms = y.s.vms ∧
      («host_session::stopPeer» («host_session::reportLost» y)).s.nextId = y.s.nextId ∧
      («host_session::stopPeer» («host_session::reportLost» y)).s.ending = y.s.ending ∧
      («host_session::stopPeer» («host_session::reportLost» y)).s.lostReported =
        (y.s.lostReported || decide (y.s.ending = .Lost)) ∧
      (∀ req ∈ («host_session::stopPeer» («host_session::reportLost» y)).s.pending, req ∈ y.s.pending) ∧
      (∀ req ∈ («host_session::stopPeer» («host_session::reportLost» y)).s.rejected,
        req ∈ y.s.rejected ∨ req ∈ y.s.pending) := by
  have hrl : («host_session::reportLost» y).s = y.s ∧ (y.s.lostReported || decide (y.s.ending ≠ .Lost)) = true ∨
      («host_session::reportLost» y).s = { y.s with lostReported := true } ∧ y.s.lostReported = false ∧
        y.s.ending = .Lost := by
    unfold «host_session::reportLost»
    split
    · rename_i h; exact .inl ⟨rfl, h⟩
    · rename_i h
      have h' := Bool.or_eq_false_iff.mp (Bool.eq_false_iff.mpr h)
      exact .inr ⟨rfl, h'.1, Classical.not_not.mp (of_decide_eq_false h'.2)⟩
  rw [stopPeer_eq]
  rcases hrl with ⟨hs, hc⟩ | ⟨hs, hl, he⟩
  · have hlr : (y.s.lostReported || decide (y.s.ending = .Lost)) = y.s.lostReported := by
      cases hl : y.s.lostReported
      · simp only [hl, Bool.false_or] at hc ⊢; exact decide_eq_false (of_decide_eq_true hc)
      · rfl
    split
    · refine ⟨by rw [hs], by rw [hs], by rw [hs], by rw [hs, hlr], fun _ h => by rw [hs] at h; exact h,
        fun _ h => by rw [hs] at h; exact .inl h⟩
    · refine ⟨show («host_session::reportLost» y).s.vms = _ by rw [hs],
        show («host_session::reportLost» y).s.nextId = _ by rw [hs],
        show («host_session::reportLost» y).s.ending = _ by rw [hs],
        show («host_session::reportLost» y).s.lostReported = _ by rw [hs, hlr],
        fun _ h => absurd h List.not_mem_nil, fun _ h => ?_⟩
      have h' : _ ∈ («host_session::reportLost» y).s.rejected ++ («host_session::reportLost» y).s.pending := h
      rw [hs] at h'; exact List.mem_append.mp h'
  · split
    · refine ⟨by rw [hs], by rw [hs], by rw [hs], by rw [hs]; show true = _; rw [hl, he]; rfl,
        fun _ h => by rw [hs] at h; exact h, fun _ h => by rw [hs] at h; exact .inl h⟩
    · refine ⟨show («host_session::reportLost» y).s.vms = _ by rw [hs],
        show («host_session::reportLost» y).s.nextId = _ by rw [hs],
        show («host_session::reportLost» y).s.ending = _ by rw [hs],
        show («host_session::reportLost» y).s.lostReported = _ by rw [hs]; show true = _; rw [hl, he]; rfl,
        fun _ h => absurd h List.not_mem_nil, fun _ h => ?_⟩
      have h' : _ ∈ («host_session::reportLost» y).s.rejected ++ («host_session::reportLost» y).s.pending := h
      rw [hs] at h'; exact List.mem_append.mp h'

/-- The channel's close handlers: each VM ends, told to its lease's view, the host is reported lost if
it was, and every request waiting fails. -/
theorem ended_holds (st : SessionState) {job : JobRequestsState} (v : Int) (hI : InvL st job v)
    (hcc : st.chanClosed = true) (hne : st.s.ended = false) :
    InvL (stepOnWith st («host_session::sEnded» (input st st.s))).s job v ∧
    Check v (fL st v) (stepOnWith st («host_session::sEnded» (input st st.s)))
      (fL (stepOnWith st («host_session::sEnded» (input st st.s))).s v) := by
  let x0 := input st st.s
  obtain ⟨y0, heq, hsk0, -, hch0, hse0, hpo0, hvms0, hend0, hlr0⟩ := sEnded_eq x0 hne
  have hn0 : y0.s.nextId = st.s.nextId := hsk0.nextId
  have hids0 : ∀ w, w ∈ vmIds y0.s ↔ w ∈ vmIds st.s := fun w => by
    rw [mem_vmIds_iff, mem_vmIds_iff, hvms0, hn0]; rfl
  have hr0 : ∀ w, (Quint.Map.get y0.s.vms w).ref = (Quint.Map.get st.s.vms w).ref := fun w => by rw [hvms0]; rfl
  obtain ⟨js, o, ho, hskz, hchz, hsez, hpoz⟩ := shut_spec y0 («host_session::vmIds» y0.s) («host_session::closedExit» y0.s)
  -- Ending each VM, told to its lease's view.
  have hfold : Told st true v y0 (Quint.Set.fold («host_session::vmIds» y0.s) y0
        (fun y id => «host_session::markExited» y id («host_session::closedExit» y0.s) true)) ∧
      Skel (Quint.Set.fold («host_session::vmIds» y0.s) y0
        (fun y id => «host_session::markExited» y id («host_session::closedExit» y0.s) true)).s y0.s ∧
      KeepsLeases (Quint.Set.fold («host_session::vmIds» y0.s) y0
        (fun y id => «host_session::markExited» y id («host_session::closedExit» y0.s) true)).s y0.s :=
    Quint.Set.fold_induction (P := fun y => Told st true v y0 y ∧ Skel y.s y0.s ∧ KeepsLeases y.s y0.s)
      ⟨Told.refl _ _ _ _, Skel.rfl' _, ⟨fun _ => rfl, rfl, rfl, rfl, rfl⟩⟩
      (fun acc id _ ⟨ht, hs, hk⟩ => by
        exact ⟨ht.trans (told_markExited st true v acc id _ (hI.finds.congr (hs.same.trans ⟨hids0, hr0, hsk0.ids⟩))),
          (skel_markExited _ _ _ _).trans hs, (keepsLeases_markExited _ _ _ _).trans hk⟩)
  generalize Quint.Set.fold («host_session::vmIds» y0.s) y0
    (fun y id => «host_session::markExited» y id («host_session::closedExit» y0.s) true) = y2 at hfold heq hskz hchz hsez hpoz
  obtain ⟨ht2, hs2, hk2⟩ := hfold
  rw [← heq] at hskz hchz hsez hpoz
  -- Reporting the host lost, and failing every request waiting.
  have hT : Told st true v y0 («host_session::sEnded» x0) := by
    rw [heq]; exact (ht2.trans (told_reportLost st v y2)).trans (told_stopPeer st true v _)
  obtain ⟨hvz, hnz, hez, hlz, hpz, hrz⟩ := shut_s y2
  rw [← heq] at hvz hnz hez hlz hpz hrz
  -- Read from outside: nothing sent, the end of the stream sent already.
  obtain ⟨hst, hout⟩ := stepOnWith_unsent st _ (hsez.trans hse0)
  have hown := stepOnWith_own st _ js o (by rw [hpoz, hpo0]; rfl)
  have htj := stepOnWith_toJob st («host_session::sEnded» x0)
  have hzc : («host_session::sEnded» x0).chanClosed = true := hchz.trans hch0
  rw [hzc, hcc] at hst hout
  generalize hres : stepOnWith st («host_session::sEnded» x0) = res at hst hout htj hown
  -- The session's VMs, of the same leases, their leases as they were.
  have hidsz : ∀ w, w ∈ vmIds («host_session::sEnded» x0).s ↔ w ∈ vmIds st.s := fun w => by
    rw [mem_vmIds_iff, mem_vmIds_iff, hvz, hnz, hs2.keys, hs2.nextId, hvms0, hn0]; rfl
  have hrz' : ∀ w, (Quint.Map.get («host_session::sEnded» x0).s.vms w).ref = (Quint.Map.get st.s.vms w).ref :=
    fun w => by rw [hvz, hs2.ref, hr0]
  have hleasez : ∀ w, (Quint.Map.get («host_session::sEnded» x0).s.vms w).lease = (Quint.Map.get st.s.vms w).lease :=
    fun w => by rw [hvz, hk2.lease, hvms0]; rfl
  have hsz : SameVms («host_session::sEnded» x0).s st.s := ⟨hidsz, hrz', hskz.ids.trans hsk0.ids⟩
  have hidv : vmIdOf («host_session::sEnded» x0).s v = vmIdOf st.s v := hsz.vmIdOf v
  have hgu : res.s.gaveUp = st.gaveUp := by rw [hst]
  refine ⟨?_, check_of v (K0 := fL st v) (by rw [hout]; rfl) ?_⟩
  · rw [hst]
    refine hI.keepIds hsz (by rw [hnz, hs2.nextId, hn0]; exact Int.le_refl _) rfl (fun h => ?_) ?_
      (fun _ => rfl) (fun _ => rfl) (fun _ => rfl) ?_ ?_ ?_
    · -- A lease given up was answered: its VM's lease as it was.
      have hb := hI.gaveUp h
      show («host_session::vmOfLease» («host_session::sEnded» x0).s v).lease ≠ .LPending
      by_cases hw : 0 ≤ vmIdOf st.s v
      · rw [vmOfLease_eq _ v (by rw [hidv]; exact hw), hidv, hleasez]
        rw [vmOfLease_eq _ v hw] at hb; exact hb
      · rw [vmOfLease_none _ v (by rw [hidv]; omega)]
        rw [vmOfLease_none _ v (by omega)] at hb; exact hb
    · -- It reported the host lost exactly if lost, as it reports it now if lost and not yet reported.
      show («host_session::sEnded» x0).s.lostReported = true ↔ («host_session::sEnded» x0).s.ending = .Lost
      rw [hlz, hez, hk2.lost, hk2.ending, hlr0, hend0]
      have hl := hI.lostEq
      simp only [x0, input] at hl ⊢
      rw [hl]
      generalize st.s.ending = e
      cases e <;> decide
    · -- What waits, or failed, is what waited, or failed, before.
      have hp0 : y2.s.pending = st.s.pending := hk2.pending.trans hsk0.pending
      have hrj0 : y2.s.rejected = st.s.rejected := hk2.rejected.trans hsk0.rejected
      intro req hreq
      have h := hpz req hreq
      rw [hp0] at h
      exact (hidsz _).mpr (hI.pendingOk req h)
    · have hp0 : y2.s.pending = st.s.pending := hk2.pending.trans hsk0.pending
      have hrj0 : y2.s.rejected = st.s.rejected := hk2.rejected.trans hsk0.rejected
      intro req hreq
      rcases hrz req hreq with h | h
      · rw [hrj0] at h; exact (hidsz _).mpr (hI.rejectedOk req h)
      · rw [hp0] at h; exact (hidsz _).mpr (hI.pendingOk req h)
    · intro m hm; rw [hown] at hm; exact hI.ownSettle ho m hm
  · -- What it told the job: each VM's end, and the host's loss.
    rw [htj]
    have hf := hT.fold (by rw [hpo0]; rfl)
    have hA0 : A st y0.s true v = fL st v := by
      rw [show fL st v = A st st.s st.chanClosed v from rfl, hcc, A_def, A_def, vmIdOf_vms hvms0 hn0 hsk0.ids,
        vmOfLease_vms hvms0 hn0 hsk0.ids, hend0, hlr0]
      congr 1
      exact stopped_lost' _
    rw [hA0] at hf
    rw [hf, show fL res.s v = A res.s res.s.s res.s.chanClosed v from rfl, hst]
    rfl

theorem R_steps_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_steps_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_steps x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ _ _ _ v hv h0
  have hI := (invL_iff _ _ _ _ _ _).mp (h0 v hv)
  unfold R_steps
  rw [Quint.Set.forall_eq_true]
  intro p _
  rw [Quint.implies_eq_true]
  intro hcan
  simp only [Bool.and_eq_true]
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
      have H := settle_holds st rest v hI hown
      exact ⟨⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩
  | RunEnded =>
    -- The channel's close handlers.
    have hcan' : st.chanClosed = true ∧ st.s.ended = false := by
      simpa [«session_component::can»] using hcan
    have hstep : «session_component::step» st .RunEnded = stepOnWith st («host_session::sEnded» (input st st.s)) := by
      unfold «session_component::step»
      exact stepOn_eq st .SEnded (by simp)
    rw [hstep]
    have H := ended_holds st v hI hcan'.1 hcan'.2
    exact ⟨⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩

/-! ## What the host sends -/

/-- An answer from the host: the same VMs, of the same leases; a lease changed only if pending; fewer
requests waiting; the rest as it was, and only the job told. -/
structure Ans (x y : SS) : Prop where
  same : SameVms y.s x.s
  lease : ∀ w, (Quint.Map.get y.s.vms w).lease = (Quint.Map.get x.s.vms w).lease ∨
    (Quint.Map.get x.s.vms w).lease = .LPending
  nextId : y.s.nextId = x.s.nextId
  pending : ∀ r ∈ y.s.pending, r ∈ x.s.pending
  rejected : y.s.rejected = x.s.rejected
  closed : y.s.closed = x.s.closed
  peerClosed : y.s.peerClosed = x.s.peerClosed
  ending : y.s.ending = x.s.ending
  lost : y.s.lostReported = x.s.lostReported
  chan : y.chanClosed = x.chanClosed
  sent : y.sent = x.sent
  posts : ∃ js : List JMsg, y.posts = x.posts ++ js.map Msg.ToJob

theorem Ans.refl (x : SS) : Ans x x :=
  ⟨⟨fun _ => .rfl, fun _ => rfl, rfl⟩, fun _ => .inl rfl, rfl, fun _ h => h, rfl, rfl, rfl, rfl, rfl, rfl, rfl, ⟨[], by simp⟩⟩

theorem Ans.trans {x y z : SS} (h₁ : Ans x y) (h₂ : Ans y z) : Ans x z := by
  obtain ⟨j₁, hj₁⟩ := h₁.posts
  obtain ⟨j₂, hj₂⟩ := h₂.posts
  refine ⟨h₂.same.trans h₁.same, fun w => ?_,
    h₂.nextId.trans h₁.nextId, fun r h => h₁.pending r (h₂.pending r h), h₂.rejected.trans h₁.rejected,
    h₂.closed.trans h₁.closed, h₂.peerClosed.trans h₁.peerClosed, h₂.ending.trans h₁.ending, h₂.lost.trans h₁.lost,
    h₂.chan.trans h₁.chan, h₂.sent.trans h₁.sent, ⟨j₁ ++ j₂, by rw [hj₂, hj₁]; simp⟩⟩
  rcases h₂.lease w with h | h <;> rcases h₁.lease w with h' | h'
  · exact .inl (h.trans h')
  · exact .inr h'
  · exact .inr (h'.symm.trans h)
  · exact .inr h'

theorem ans_markExited (x : SS) (id : Int) (r : Reason) (b : Bool) : Ans x («host_session::markExited» x id r b) := by
  have hq := quiet_markExited x id r b
  have hk := keepsLeases_markExited x id r b
  exact ⟨hq.skel.same, fun w => .inl (hk.lease w), hq.skel.nextId,
    fun r h => hq.skel.pending ▸ h, hq.skel.rejected, hq.skel.closed, hq.skel.peerClosed, hk.ending, hk.lost, hq.chan,
    hq.sent, hq.posts⟩

theorem ans_answered (x : SS) (req : Req) : Ans x («host_session::answered» x req).1 := by
  have ha := answered_answer x req
  unfold «host_session::answered»
  exact ⟨⟨fun _ => .rfl, fun _ => rfl, rfl⟩, fun _ => .inl rfl, rfl, fun r h => (List.mem_filter.mp h).1, rfl, rfl, rfl, rfl,
    rfl, rfl, rfl, ⟨[], by simp⟩⟩

/-- A pending lease answered, and the job told. -/
theorem ans_lease (x : SS) (id : Int) (L : LeaseState) (j : JMsg) (hid : id ∈ vmIds x.s)
    (hp : (Quint.Map.get x.s.vms id).lease = .LPending) :
    Ans x («host_session::post» («host_session::updVm» x id fun y => { y with lease := L }) (.ToJob j)) := by
  have hsk := skel_updVm x id (fun y => { y with lease := L }) (mem_vmIds hid) (fun _ => rfl) (fun _ => rfl)
  refine ⟨hsk.same, fun w => ?_, rfl, fun _ h => h, rfl, rfl, rfl, rfl, rfl, rfl, rfl, ⟨[j], rfl⟩⟩
  show (Quint.Map.get (Quint.Map.setBy x.s.vms id _) w).lease = _ ∨ _
  rw [Quint.Map.get_setBy]
  split
  · rename_i e; rw [← e]; exact .inr hp
  · exact .inl rfl

/-- A request answered tells nothing, and changes nothing the view sees. -/
theorem told_answered (st : SessionState) (c : Bool) (v : Int) (x : SS) (req : Req) :
    Told st c v x («host_session::answered» x req).1 :=
  Told.same rfl (A_congr (vmIdOf_vms rfl rfl rfl v) (fun _ => ⟨rfl, rfl⟩) rfl rfl)

/-- The view's lease, pending and not given up, may be answered while the channel is open. -/
theorem may_answer (st : SessionState) (v : Int) (x : SS) (id : Int) (X : JobTold) (hf : Finds x.s v)
    (hid : id ∈ vmIds x.s)
    (hp : (Quint.Map.get x.s.vms id).lease = .LPending)
    (hg : Quint.Set.mem v st.gaveUp = true → («host_session::vmOfLease» x.s v).lease ≠ .LPending)
    (hX : ∀ k : ByLeaseSessionState, «by_lease_session::may_toJob» k X = («by_lease_session::answerable» k && !k.closed)) :
    (Quint.Map.get x.s.vms id).ref = v → «by_lease_session::may_toJob» (A st x.s false v) X = true := fun hv => by
  have hx : vmIdOf x.s v = id := (hf.unique id hid hv).symm
  have hx0 : 0 ≤ vmIdOf x.s v := by rw [hx]; exact ((mem_vmIds_iff _ _).mp hid).2.1
  have hgv : Quint.Set.mem v st.gaveUp = false :=
    Bool.eq_false_iff.mpr fun h => hg h (by rw [vmOfLease_eq _ _ hx0, hx]; exact hp)
  have hgv' : v ∉ st.gaveUp := by simpa using hgv
  rw [hX, A_def, vmOfLease_eq _ _ hx0, hx, hp]
  simp [«by_lease_session::answerable», hgv', hx ▸ hx0]

/-- A message from the host: an answer, told as the contract allows while the channel is open; or a
breach, after ending a VM at most. -/
theorem received_L (st : SessionState) (v : Int) (x : SS) (h : H2C)
    (hf : Finds x.s v)
    (hpend : ∀ req ∈ x.s.pending, reqId req ∈ vmIds x.s)
    (hg : Quint.Set.mem v st.gaveUp = true → («host_session::vmOfLease» x.s v).lease ≠ .LPending) :
    (Told st false v x («host_session::sReceived» x h) ∧ Ans x («host_session::sReceived» x h)) ∨
      ∃ y, Told st true v x y ∧ Ans x y ∧ «host_session::sReceived» x h = «host_session::breach» y := by
  -- After a request answered: the same VMs, of the same leases.
  have hA := fun req => ans_answered x req
  have hf1 := fun req => hf.congr (hA req).same
  unfold «host_session::sReceived»
  split
  · exact .inl ⟨Told.refl _ _ _ _, Ans.refl _⟩
  cases h with
  | LeaseOk id =>
    left; dsimp only; split
    · rename_i hc
      have hc' := (Bool.and_eq_true _ _).mp hc
      have hid : id ∈ vmIds x.s := hpend _ (answered_found x _ hc'.1)
      have hid1 := ((hA (.LeaseReq id)).same.mem id).mpr hid
      have hp : (Quint.Map.get («host_session::answered» x (.LeaseReq id)).1.s.vms id).lease = .LPending :=
        of_decide_eq_true hc'.2
      refine ⟨(told_answered st false v x _).trans (told_answer st false v _ id .LHandedOut _ .ToldLeased (hf1 _)
        hid1 (by decide) (alpha_leased _ _) (fun _ => rfl) (may_answer st v _ id _ (hf1 _) hid1 hp hg (fun _ => rfl))),
        (hA _).trans (ans_lease _ id _ _ hid1 hp)⟩
    · exact ⟨told_answered st false v x _, hA _⟩
  | LeaseErr id =>
    left; dsimp only; split
    · rename_i hc
      have hc' := (Bool.and_eq_true _ _).mp hc
      have hid : id ∈ vmIds x.s := hpend _ (answered_found x _ hc'.1)
      have hid1 := ((hA (.LeaseReq id)).same.mem id).mpr hid
      have hp : (Quint.Map.get («host_session::answered» x (.LeaseReq id)).1.s.vms id).lease = .LPending :=
        of_decide_eq_true hc'.2
      unfold «host_session::refuseLease»
      refine ⟨(told_answered st false v x _).trans (told_answer st false v _ id (.LFailed .FRefused) _ (.ToldFailed .FRefused)
        (hf1 _) hid1 (by decide) (alpha_failed _ _) (fun _ => rfl)
        (may_answer st v _ id _ (hf1 _) hid1 hp hg (fun _ => rfl))), (hA _).trans (ans_lease _ id _ _ hid1 hp)⟩
    · exact ⟨told_answered st false v x _, hA _⟩
  | DisposeOk id =>
    left; dsimp only; split
    · exact ⟨(told_answered st false v x _).trans (told_markExited st false v _ id _ (hf1 _)),
        (hA _).trans (ans_markExited _ _ _ _)⟩
    · exact ⟨told_answered st false v x _, hA _⟩
  | DisposeErr id =>
    left; dsimp only; split
    · exact ⟨(told_answered st false v x _).trans (told_markExited st false v _ id _ (hf1 _)),
        (hA _).trans (ans_markExited _ _ _ _)⟩
    · exact ⟨told_answered st false v x _, hA _⟩
  | Exited e =>
    dsimp only; split
    · exact .inl ⟨told_markExited st false v x _ _ hf, ans_markExited _ _ _ _⟩
    · exact .inr ⟨x, Told.refl _ _ _ _, Ans.refl _, rfl⟩
  | ExitedInvalid id =>
    refine .inr ⟨_, ?_, ?_, rfl⟩
    · split
      · exact told_markExited st true v x _ _ hf
      · exact Told.refl _ _ _ _
    · split
      · exact ans_markExited _ _ _ _
      · exact Ans.refl _
  | Garbage => exact .inl ⟨Told.refl _ _ _ _, Ans.refl _⟩
  | Request => exact .inr ⟨x, Told.refl _ _ _ _, Ans.refl _, rfl⟩
  | Oversized => exact .inl ⟨Told.refl _ _ _ _, Ans.refl _⟩

/-- A breach: the host is lost, told if not before, and every request waiting fails. -/
theorem told_breach (st : SessionState) (v : Int) (y : SS) : Told st true v y («host_session::breach» y) := by
  unfold «host_session::breach»
  have hrec : Told st true v y (recorded y .Lost) := by
    refine Told.same (by unfold recorded; split <;> rfl) ?_
    rw [A_recorded, A_def, ← stopped_lost]
  exact (hrec.trans (told_end st v y .Lost)).trans (told_stopPeer st true v _)

/-- A step that keeps the channel, sends nothing, and tells only the job, read from outside. -/
theorem stepOnWith_calm (st : SessionState) (r : SS) (hc : r.chanClosed = st.chanClosed) (hs : r.sent = [])
    (hp : ∃ js : List JMsg, r.posts = js.map Msg.ToJob) :
    (stepOnWith st r).s = { st with s := r.s } ∧ (stepOnWith st r).out.toHost = [] := by
  obtain ⟨js, hp⟩ := hp
  have ho := foldl_toJob (fun l p => match p with | .ToSession x => l ++ [x] | .ToJob _ => l) (fun _ _ => rfl) js st.own
  simp only [stepOnWith, hs, hc, hp, List.nil_append, Quint.List.foldl, List.foldl]
  refine ⟨?_, by simp⟩
  cases st; simp only [SessionState.mk.injEq, true_and, and_true]
  exact ⟨by simp, ho⟩

/-- Failing every request waiting keeps the VMs, how the host ends, and the channel. -/
theorem stopPeer_keeps (z : SS) :
    («host_session::stopPeer» z).s.vms = z.s.vms ∧ («host_session::stopPeer» z).s.nextId = z.s.nextId ∧
      («host_session::stopPeer» z).s.ending = z.s.ending ∧
      («host_session::stopPeer» z).s.lostReported = z.s.lostReported := by
  rw [stopPeer_eq]; split <;> exact ⟨rfl, rfl, rfl, rfl⟩

theorem settle_only' (c : Prop) [Decidable c] : ∀ m ∈ (if c then [SMsg.SSettle] else []), m = .SSettle := by
  intro m hm
  split at hm
  · exact List.mem_singleton.mp hm
  · exact absurd hm List.not_mem_nil

/-- A message from the host, read while the channel is open. -/
theorem received_holds (st : SessionState) {job : JobRequestsState} (v : Int) (hI : InvL st job v)
    (hcc : st.chanClosed = false) (h : H2C) :
    InvL (stepOnWith st («host_session::sReceived» (input st st.s) h)).s job v ∧
      Check v (fL st v) (stepOnWith st («host_session::sReceived» (input st st.s) h))
        (fL (stepOnWith st («host_session::sReceived» (input st st.s) h)).s v) := by
  let x := input st st.s
  have hsc : st.s.closed = false := Bool.eq_false_iff.mpr fun h => by rw [hI.closed h] at hcc; exact absurd hcc (by decide)
  have hpc : st.s.peerClosed = false := Bool.eq_false_iff.mpr fun h => by rw [hI.peerClosed h] at hcc; exact absurd hcc (by decide)
  have hg : Quint.Set.mem v st.gaveUp = true → («host_session::vmOfLease» x.s v).lease ≠ .LPending :=
    fun h => hI.gaveUp (by simpa using h)
  have hK : fL st v = A st x.s st.chanClosed v := rfl
  have htj := stepOnWith_toJob st («host_session::sReceived» x h)
  rcases received_L st v x h hI.finds hI.pendingOk hg with ⟨hT, hA⟩ | ⟨y, hT, hA, hb⟩
  · -- An answer: the channel open, nothing sent the host.
    obtain ⟨js, hpo⟩ := hA.posts
    obtain ⟨hst, hout⟩ := stepOnWith_calm st _ hA.chan hA.sent ⟨js, by rw [hpo]; rfl⟩
    have hidv : vmIdOf («host_session::sReceived» x h).s v = vmIdOf st.s v := hA.same.vmIdOf v
    refine ⟨?_, ?_⟩
    · rw [hst]
      refine hI.keepIds hA.same (Int.le_of_eq hA.nextId.symm) rfl (fun hgv => ?_) (by rw [hA.lost, hA.ending]; exact hI.lost)
        (fun h => hI.closed (hA.closed ▸ h)) (fun h => hI.peerClosed (hA.peerClosed ▸ h))
        (fun h => hI.rejected (hA.rejected ▸ h)) (fun req hr => (hA.same.mem _).mpr (hI.pendingOk req (hA.pending req hr)))
        (fun req hr => (hA.same.mem _).mpr (hI.rejectedOk req (hA.rejected ▸ hr))) hI.own
      -- A lease given up was answered: not pending, so not answered now.
      have hb := hI.gaveUp hgv
      show («host_session::vmOfLease» («host_session::sReceived» x h).s v).lease ≠ .LPending
      by_cases hw : 0 ≤ vmIdOf st.s v
      · rw [vmOfLease_eq _ v (by rw [hidv]; exact hw), hidv]
        rw [vmOfLease_eq _ v hw] at hb
        rcases hA.lease (vmIdOf st.s v) with h | h
        · rw [h]; exact hb
        · exact absurd h hb
      · rw [vmOfLease_none _ v (by rw [hidv]; omega)]
        rw [vmOfLease_none _ v (by omega)] at hb; exact hb
    · refine check_of v (K0 := fL st v) (by rw [hout]; rfl) ?_
      rw [htj]
      have hf := hT.fold rfl
      rw [hcc] at hst
      rw [hK, hcc, hf, show fL (stepOnWith st _).s v = A (stepOnWith st _).s (stepOnWith st _).s.s
        (stepOnWith st _).s.chanClosed v from rfl, hst]
      rfl
  · -- A breach: the host lost, the channel closed with its end sent, every request waiting failed.
    rw [hb] at htj ⊢
    have hyc : y.s.closed = false := hA.closed.trans hsc
    have hyp : y.s.peerClosed = false := hA.peerClosed.trans hpc
    obtain ⟨js, hbs, -, -, hbp, hbrj, hbc, hbsent, hbposts⟩ := breach_spec y hyc hyp
    obtain ⟨js0, hyp0⟩ := hA.posts
    obtain ⟨hst, hout⟩ := stepOnWith_unsent st _ (hbsent.trans hA.sent)
    have hown := stepOnWith_own st («host_session::breach» y) (js0 ++ js)
      (if y.s.rejected = [] ∧ y.s.pending ≠ [] then [SMsg.SSettle] else []) (by rw [hbposts, hyp0]; split <;> simp [x, input])
    rw [hbc, hcc] at hst hout
    -- What the breach keeps: the VMs of `y`, how the host ends recorded.
    have hsp := stopPeer_keeps («host_session::end» y .Lost)
    obtain ⟨hev, hen, -, -, -, -⟩ := end_shape y .Lost
    have hvb : («host_session::breach» y).s.vms = y.s.vms := hsp.1.trans hev
    have hnb : («host_session::breach» y).s.nextId = y.s.nextId := hsp.2.1.trans hen
    have hlb : («host_session::breach» y).s.lostReported = true ↔ («host_session::breach» y).s.ending = .Lost := by
      show («host_session::stopPeer» _).s.lostReported = true ↔ («host_session::stopPeer» _).s.ending = .Lost
      rw [hsp.2.2.2, hsp.2.2.1]
      exact end_lost y .Lost (by rw [hA.lost, hA.ending]; exact hI.lost)
    have hids : ∀ w, w ∈ vmIds («host_session::breach» y).s ↔ w ∈ vmIds st.s := fun w => by
      rw [mem_vmIds_iff, mem_vmIds_iff, hvb, hnb, ← mem_vmIds_iff, ← mem_vmIds_iff]; exact hA.same.mem w
    have hr : ∀ w, (Quint.Map.get («host_session::breach» y).s.vms w).ref = (Quint.Map.get st.s.vms w).ref :=
      fun w => by rw [hvb]; exact hA.same.ref w
    have hsb : SameVms («host_session::breach» y).s st.s := ⟨hids, hr, ((stopPeer_ids _).trans (end_ids _ _)).trans hA.same.ids⟩
    have hidv : vmIdOf («host_session::breach» y).s v = vmIdOf st.s v := hsb.vmIdOf v
    refine ⟨?_, ?_⟩
    · rw [hst]
      refine hI.keepIds hsb (by rw [hnb, hA.nextId]; exact Int.le_refl _) rfl (fun hgv => ?_) hlb
        (fun _ => rfl) (fun _ => rfl) (fun _ => rfl) (fun _ hr => by rw [hbp] at hr; exact absurd hr List.not_mem_nil)
        (fun req hr' => ?_) ?_
      · have hb := hI.gaveUp hgv
        show («host_session::vmOfLease» («host_session::breach» y).s v).lease ≠ .LPending
        by_cases hw : 0 ≤ vmIdOf st.s v
        · rw [vmOfLease_eq _ v (by rw [hidv]; exact hw), hidv, hvb]
          rw [vmOfLease_eq _ v hw] at hb
          rcases hA.lease (vmIdOf st.s v) with h | h
          · rw [h]; exact hb
          · exact absurd h hb
        · rw [vmOfLease_none _ v (by rw [hidv]; omega)]
          rw [vmOfLease_none _ v (by omega)] at hb; exact hb
      · rw [hbrj] at hr'
        rcases List.mem_append.mp hr' with hr' | hr'
        · exact (hids _).mpr (hI.rejectedOk req (hA.rejected ▸ hr'))
        · exact (hids _).mpr (hI.pendingOk req (hA.pending req hr'))
      · intro m hm; rw [hown, hA.rejected, show y.s.pending = y.s.pending from rfl] at hm
        exact hI.ownSettle (settle_only' _) m hm
    · refine check_of v (K0 := { fL st v with closed := true }) ?_ ?_
      · rw [hout]
        simp [Quint.List.foldl, hostStep, «by_lease::alpha_c2h», «by_lease_session::send_toHost»,
          «by_lease_session::may_toHost», show (fL st v).closed = false from hcc]
      · rw [htj]
        have hf := (hT.trans (told_breach st v y)).fold rfl
        rw [show { fL st v with closed := true } = A st x.s true v by rw [hK, A_def, A_def]] at *
        rw [hf, show fL (stepOnWith st _).s v = A (stepOnWith st _).s (stepOnWith st _).s.s
          (stepOnWith st _).s.chanClosed v from rfl, hst]
        rfl

theorem with_chanClosed (x : SessionState) (h : x.chanClosed = true) : { x with chanClosed := true } = x := by
  cases x; cases h; rfl

/-- Ending the host closes the channel, the session's invariant at any view tells. -/
theorem end_chan (st : SessionState) {job : JobRequestsState} {v : Int} (hI : InvL st job v) (e : Ending) :
    (stepOnWith st («host_session::end» (input st st.s) e)).s.chanClosed = true := by
  obtain ⟨hst, -⟩ := stepOnWith_silent st st.s _ (silent_end (input st st.s) e)
  obtain ⟨-, -, hch⟩ := end_s (input st st.s) e
  rw [hst]
  show («host_session::end» (input st st.s) e).chanClosed = true
  rw [hch]
  show (st.chanClosed || !st.s.closed) = true
  cases hc : st.chanClosed
  · have hsc : st.s.closed = false := Bool.eq_false_iff.mpr fun h => by rw [hI.closed h] at hc; exact absurd hc (by decide)
    rw [hsc]; rfl
  · rfl

theorem R_wire_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_wire_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_wire x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire _ _ _ m v hv h0
  have hI := (invL_iff _ _ _ _ _ _).mp (h0 v hv)
  have hf : fL st v = A st st.s st.chanClosed v := rfl
  unfold R_wire
  rw [Quint.implies_eq_true]
  intro _
  simp only []
  unfold «session_component::receive_wire»
  by_cases hcc : st.chanClosed = true
  · -- Once the channel closed, frames are dropped unread.
    rw [ite_eq_left hcc]
    have hfc : { fL st v with closed := true } = fL st v := by rw [hf, A_def, hcc]
    cases m <;> simp only [«by_lease::alpha_h2c», Quint.List.foldl, List.foldl, «by_lease_session::receive_wire»,
      «by_lease_session::unchanged», Bool.and_eq_true, decide_true, ↓reduceIte,
      hfc] <;> exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr hI, trivial⟩, trivial⟩, by simp⟩
  have hcc' : st.chanClosed = false := Bool.eq_false_iff.mpr hcc
  rw [ite_eq_right hcc]
  cases m with
  | FromHostEnd =>
    -- The end of the host's stream closes the channel.
    simp only [«by_lease::alpha_h2c», Quint.List.foldl, List.foldl, «by_lease_session::receive_wire»,
      «by_lease_session::unchanged», Bool.and_eq_true, decide_true, ↓reduceIte]
    refine ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr ?_, trivial⟩, trivial⟩, ?_⟩
    · exact hI.sameVms rfl rfl rfl rfl rfl rfl rfl hI.lost (fun _ => rfl) (fun _ => rfl) (fun _ => rfl) hI.own
    · exact decide_eq_true rfl
  | FromHostMsg h =>
    simp only [«by_lease::alpha_h2c», Quint.List.foldl, List.foldl, «by_lease_session::receive_wire»,
      «by_lease_session::unchanged», Bool.and_eq_true]
    split
    · -- One over the bound kills the host: it ends, lost.
      have hrecv : «session_component::stepOn» st .SKill = stepOnWith st («host_session::end» (input st st.s) .Lost) := by
        rw [stepOn_eq st _ (by simp)]; rfl
      rw [hrecv, with_chanClosed _ (end_chan st hI .Lost)]
      have H := end_holds st .Lost (job' := job) v hI rfl (fL st v) (K_lost st v) rfl
      exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩
    · -- A message the session reads.
      have hrecv : «session_component::stepOn» st (.SReceived h) =
          stepOnWith st («host_session::sReceived» (input st st.s) h) := by
        rw [stepOn_eq st _ (by simp)]; rfl
      rw [hrecv]
      have H := received_holds st v hI hcc' h
      exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, trivial⟩, H.2.1⟩, H.2.2⟩

/-! ## What the job asks -/

/-- Closing the channel changes nothing but whether the session and its channel are closed. -/
theorem close_facts (y : SS) :
    («host_session::close» y).s.vms = y.s.vms ∧ («host_session::close» y).s.nextId = y.s.nextId ∧
      («host_session::close» y).s.ending = y.s.ending ∧ («host_session::close» y).s.lostReported = y.s.lostReported ∧
      («host_session::close» y).s.pending = y.s.pending ∧ («host_session::close» y).s.rejected = y.s.rejected ∧
      («host_session::close» y).sent = y.sent ∧ («host_session::close» y).posts = y.posts ∧
      («host_session::close» y).chanClosed = (y.chanClosed || !y.s.closed) := by
  rw [close_eq]
  split
  · rename_i h; refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, ?_⟩; rw [h]; simp
  · rename_i h; refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, ?_⟩; simp [Bool.eq_false_iff.mpr h]

/-- A request, failed at once, failed as the channel closed, or sent: the VMs and how the host ends as they
were, the request waiting or failed, `settle` posted to itself at most. -/
theorem request_spec (p : SS) (req : Req) (m : C2H) :
    («host_session::request» p req m).s.vms = p.s.vms ∧ («host_session::request» p req m).s.nextId = p.s.nextId ∧
      («host_session::request» p req m).s.ending = p.s.ending ∧
      («host_session::request» p req m).s.lostReported = p.s.lostReported ∧
      («host_session::request» p req m).chanClosed = p.chanClosed ∧
      («host_session::request» p req m).sent =
        (if p.s.peerClosed = false ∧ p.chanClosed = false then p.sent ++ [m] else p.sent) ∧
      (∀ r ∈ («host_session::request» p req m).s.pending, r ∈ p.s.pending ∨ r = req) ∧
      (∀ r ∈ («host_session::request» p req m).s.rejected, r ∈ p.s.rejected ∨ r ∈ p.s.pending ∨ r = req) ∧
      ((«host_session::request» p req m).s.closed = true → p.s.closed = true ∨ p.chanClosed = true) ∧
      ((«host_session::request» p req m).s.peerClosed = true → p.s.peerClosed = true ∨ p.chanClosed = true) ∧
      ((«host_session::request» p req m).s.rejected ≠ [] →
        p.s.rejected ≠ [] ∨ p.s.peerClosed = true ∨ p.chanClosed = true) ∧
      ∃ o : List SMsg, (∀ x ∈ o, x = .SSettle) ∧ («host_session::request» p req m).posts = p.posts ++ o.map Msg.ToSession := by
  rw [request_eq]
  by_cases hpc : p.s.peerClosed = true
  · -- Failed at once.
    rw [ite_eq_left hpc, reject_eq]
    refine ⟨rfl, rfl, rfl, rfl, rfl, ?_, fun r h => .inl h,
      fun r h => (List.mem_append.mp h).elim .inl (fun h => .inr (.inr (List.mem_singleton.mp h))),
      .inl, fun _ => .inl hpc, fun _ => .inr (.inl hpc),
      ⟨if p.s.rejected = [] then [.SSettle] else [], settle_only' _, ?_⟩⟩
    · show p.sent = _
      rw [ite_eq_right (fun h => absurd (hpc.symm.trans h.1) (by decide))]
    · show (if _ then _ else _) = _
      split <;> simp
  · rw [ite_eq_right hpc, send_eq]
    by_cases hcc : p.chanClosed = true
    · -- Failed as the channel closed: every request waiting fails.
      rw [ite_eq_left hcc, stopPeer_eq, ite_eq_right hpc]
      obtain ⟨c1, c2, c3, c4, c5, c6, c7, c8, c9⟩ := close_facts
        { p with s := { p.s with peerClosed := true, pending := [], rejected := p.s.rejected ++ (p.s.pending ++ [req]) },
                 posts := if p.s.rejected = [] ∧ p.s.pending ++ [req] ≠ [] then p.posts ++ [.ToSession .SSettle] else p.posts }
      refine ⟨c1, c2, c3, c4, ?_, ?_, fun r h => ?_, fun r h => ?_, fun _ => .inr hcc, fun _ => .inr hcc,
        fun _ => .inr (.inr hcc), ⟨if p.s.rejected = [] ∧ p.s.pending ++ [req] ≠ [] then [.SSettle] else [],
          settle_only' _, ?_⟩⟩
      · rw [c9]; show (p.chanClosed || _) = p.chanClosed; rw [hcc]; rfl
      · rw [c7]
        show p.sent = _
        rw [ite_eq_right (fun h : p.s.peerClosed = false ∧ p.chanClosed = false => absurd (hcc.symm.trans h.2) (by decide))]
      · rw [c5] at h; exact absurd h List.not_mem_nil
      · rw [c6] at h
        rcases List.mem_append.mp h with h | h
        · exact .inl h
        · rcases List.mem_append.mp h with h | h
          · exact .inr (.inl h)
          · exact .inr (.inr (List.mem_singleton.mp h))
      · rw [c8]; show (if _ then _ else _) = _
        split <;> simp
    · -- Sent: it waits for the reply.
      rw [ite_eq_right hcc]
      have hpc' : p.s.peerClosed = false := Bool.eq_false_iff.mpr hpc
      have hcc' : p.chanClosed = false := Bool.eq_false_iff.mpr hcc
      refine ⟨rfl, rfl, rfl, rfl, rfl, by rw [ite_eq_left ⟨hpc', hcc'⟩], fun r h => ?_, fun r h => .inl h,
        .inl, .inl, .inl, ⟨[], fun _ h => absurd h List.not_mem_nil, by simp⟩⟩
      rcases List.mem_append.mp h with h | h
      · exact .inl h
      · exact .inr (List.mem_singleton.mp h)

/-- What a step sends the host: its requests, then the end of the stream if it closed the channel. -/
theorem stepOnWith_toHost (st : SessionState) (r : SS) :
    (stepOnWith st r).out.toHost = r.sent.map ToHostFrame.ToHostMsg ++
      (if (r.chanClosed && !st.chanClosed) = true then [ToHostFrame.ToHostEnd] else []) := by
  unfold stepOnWith
  simp only [Quint.List.foldl]
  have : ∀ acc : List ToHostFrame, List.foldl (fun l c => l ++ [ToHostFrame.ToHostMsg c]) acc r.sent =
      acc ++ r.sent.map ToHostFrame.ToHostMsg := fun acc => by
    induction r.sent generalizing acc with
    | nil => simp
    | cons c l ih => simp [ih]
  rw [this]
  split <;> simp

/-- A step's session, channel, and the leases given up, read from outside. -/
theorem stepOnWith_s (st : SessionState) (r : SS) :
    (stepOnWith st r).s.s = r.s ∧ (stepOnWith st r).s.chanClosed = r.chanClosed ∧
      (stepOnWith st r).s.gaveUp = st.gaveUp := ⟨rfl, rfl, rfl⟩

/-- Requests about VMs, sent while the channel is open: the contract allows them, and sees nothing more. -/
theorem host_msgs (v : Int) (K : ByLeaseSessionState) (l : List C2H) (h : l ≠ [] → K.closed = false) :
    Quint.List.foldl (l.map ToHostFrame.ToHostMsg) (⟨K, true⟩ : Rec_k_ok) (hostStep v) = ⟨K, true⟩ := by
  induction l with
  | nil => rfl
  | cons c l ih =>
    have hc := h (List.cons_ne_nil _ _)
    simp only [List.map_cons, Quint.List.foldl, List.foldl] at ih ⊢
    have : hostStep v ⟨K, true⟩ (.ToHostMsg c) = ⟨K, true⟩ := by
      simp [hostStep, Quint.List.foldl, «by_lease::alpha_c2h», «by_lease_session::send_toHost»,
        «by_lease_session::may_toHost», hc]
    rw [this]
    exact ih (fun _ => hc)

/-- What a step keeping the VMs, of the same leases, their leases and exits, and how the host ends, shows
the view. -/
theorem A_same {st st' : SessionState} {s s' : Session} {c : Bool} {v : Int} (hg : st'.gaveUp = st.gaveUp)
    (hs : SameVms s' s) (hle : ∀ w, (Quint.Map.get s'.vms w).lease = (Quint.Map.get s.vms w).lease)
    (hex : ∀ w, (Quint.Map.get s'.vms w).exit = (Quint.Map.get s.vms w).exit)
    (he : s'.ending = s.ending) (hl : s'.lostReported = s.lostReported) :
    A st' s' c v = A st s c v := by
  rw [A_gaveUp hg]
  exact A_congr (hs.vmIdOf v) (fun _ => ⟨hle _, hex _⟩) he hl

theorem InvL.ofJob {st : SessionState} {job job' : JobRequestsState} {v : Int} (hv : InvL st job v)
    (hjob : job'.asked = job.asked) : InvL st job' v :=
  { hv with asked := by rw [hjob]; exact hv.asked }

/-- A request about VM `i` of the session, after marking it, as `f` does, keeping its lease, exit, and ref. -/
theorem request_holds (st : SessionState) {job job' : JobRequestsState} (v : Int) (hI : InvL st job v)
    (hjob : job'.asked = job.asked) (i : Int) (hid : i ∈ vmIds st.s) (f : SVm → SVm)
    (hfr : ∀ y, (f y).ref = y.ref) (hfl : ∀ y, (f y).lease = y.lease) (hfe : ∀ y, (f y).exit = y.exit) (req : Req) (hreq : reqId req = i) (m : C2H) :
    InvL (stepOnWith st («host_session::request» («host_session::updVm» (input st st.s) i f) req m)).s job' v ∧
      Check v (fL st v) (stepOnWith st («host_session::request» («host_session::updVm» (input st st.s) i f) req m))
        (fL (stepOnWith st («host_session::request» («host_session::updVm» (input st st.s) i f) req m)).s v) := by
  let p := «host_session::updVm» (input st st.s) i f
  let q := «host_session::request» p req m
  obtain ⟨hv, hn, he, hl, hc, hsent, hpend, hrej, hcl, hpc, hrc, o, ho, hpo⟩ := request_spec p req m
  -- Each VM's ref, lease, and exit as they were.
  have hfield : ∀ (g : SVm → Int ⊕ (LeaseState ⊕ Exit)), (∀ y, g (f y) = g y) →
      ∀ w, g (Quint.Map.get q.s.vms w) = g (Quint.Map.get st.s.vms w) := by
    intro g hg w
    rw [hv]
    show g (Quint.Map.get (Quint.Map.setBy st.s.vms i f) w) = _
    rw [Quint.Map.get_setBy]
    split
    · rename_i e; rw [← e]; exact hg _
    · rfl
  have hr : ∀ w, (Quint.Map.get q.s.vms w).ref = (Quint.Map.get st.s.vms w).ref := fun w =>
    Sum.inl.inj (hfield (fun y => .inl y.ref) (fun y => by rw [hfr]) w)
  have hle : ∀ w, (Quint.Map.get q.s.vms w).lease = (Quint.Map.get st.s.vms w).lease := fun w =>
    Sum.inl.inj (Sum.inr.inj (hfield (fun y => .inr (.inl y.lease)) (fun y => by rw [hfl]) w))
  have hex : ∀ w, (Quint.Map.get q.s.vms w).exit = (Quint.Map.get st.s.vms w).exit := fun w =>
    Sum.inr.inj (Sum.inr.inj (hfield (fun y => .inr (.inr y.exit)) (fun y => by rw [hfe]) w))
  have hids : ∀ w, w ∈ vmIds q.s ↔ w ∈ vmIds st.s := fun w => by
    rw [mem_vmIds_iff, mem_vmIds_iff, hv, hn]
    show w ∈ Quint.Map.setBy st.s.vms i f ∧ _ ↔ _
    rw [Quint.Map.mem_setBy]
    exact ⟨fun ⟨h, h'⟩ => ⟨h.elim (fun e => e ▸ mem_vmIds hid) (fun h => h), h'⟩, fun ⟨h, h'⟩ => ⟨.inr h, h'⟩⟩
  have hsq : SameVms q.s st.s := ⟨hids, hr, request_ids _ _ _⟩
  have hidv : vmIdOf q.s v = vmIdOf st.s v := hsq.vmIdOf v
  have hlease : («host_session::vmOfLease» q.s v).lease = («host_session::vmOfLease» st.s v).lease := by
    by_cases hw : 0 ≤ vmIdOf st.s v
    · rw [vmOfLease_eq _ v (by rw [hidv]; exact hw), vmOfLease_eq _ v hw, hidv, hle]
    · rw [vmOfLease_none _ v (by rw [hidv]; omega), vmOfLease_none _ v (by omega)]
  obtain ⟨hss, hsc, hsg⟩ := stepOnWith_s st q
  have hown := stepOnWith_own st q [] o (by rw [hpo]; rfl)
  have hout := stepOnWith_toHost st q
  have htj := stepOnWith_toJob st q
  have hcq : q.chanClosed = st.chanClosed := hc
  rw [hcq, Bool.and_not_self] at hout
  simp only [Bool.false_eq_true, ↓reduceIte, List.append_nil] at hout
  refine ⟨?_, check_of v (K0 := fL st v) ?_ ?_⟩
  · refine hI.keepIds (st' := (stepOnWith st q).s) (by rw [hss]; exact hsq)
      (by rw [hss, hn]; exact Int.le_refl _) hjob (fun h => ?_) ?_ ?_ ?_ ?_ ?_ ?_ ?_
    · rw [hss, hlease]; rw [hsg] at h; exact hI.gaveUp h
    · rw [hss, hl, he]; exact hI.lost
    · intro h; rw [hss] at h; rw [hsc, hcq]
      exact (hcl h).elim hI.closed (fun h => h)
    · intro h; rw [hss] at h; rw [hsc, hcq]
      exact (hpc h).elim hI.peerClosed (fun h => h)
    · intro h; rw [hss] at h; rw [hsc, hcq]
      rcases hrc h with h | h | h
      · exact hI.rejected h
      · exact hI.peerClosed h
      · exact h
    · intro r h; rw [hss] at h ⊢
      rcases hpend r h with h | h
      · exact (hids _).mpr (hI.pendingOk r h)
      · rw [h, hreq]; exact (hids _).mpr hid
    · intro r h; rw [hss] at h ⊢
      rcases hrej r h with h | h | h
      · exact (hids _).mpr (hI.rejectedOk r h)
      · exact (hids _).mpr (hI.pendingOk r h)
      · rw [h, hreq]; exact (hids _).mpr hid
    · rw [hown]; exact hI.ownSettle ho
  · -- The request sent only while the channel is open.
    rw [hout, hsent]
    refine host_msgs v _ _ (fun hne => ?_)
    split at hne
    · rename_i h; exact h.2
    · exact absurd rfl hne
  · rw [htj, hpo]
    simp only [jobsOf_session]
    show (⟨fL st v, true⟩ : Rec_k_ok) = ⟨fL (stepOnWith st q).s v, true⟩
    rw [show fL (stepOnWith st q).s v = A (stepOnWith st q).s q.s st.chanClosed v by
      rw [← hcq, ← hsc, ← hss]; rfl,
      A_same hsg hsq hle hex (by rw [he]; rfl) (by rw [hl]; rfl)]
    rfl

theorem mem_union_single (s : Std.ExtTreeSet Int compare) (i k : Int) :
    k ∈ Quint.Set.union s (Quint.Set.ofList [i]) ↔ k ∈ s ∨ k = i := by
  simp

/-- Giving lease `r` up: failed, if pending, and told to its view, which sees it given up. -/
theorem giveUp_holds (st : SessionState) {job job' : JobRequestsState} (v : Int) (hI : InvL st job v)
    (hjob : job'.asked = job.asked) (r : Int) (hra : r ∈ job.asked) (st' : SessionState)
    (hst' : st' = { st with s := («host_session::sGiveUp» (input st st.s) r).s,
                            gaveUp := Quint.Set.union st.gaveUp (Quint.Set.ofList [r]) }) :
    InvL st' job' v ∧
      Check v (A st' st.s st.chanClosed v) { (stepOnWith st («host_session::sGiveUp» (input st st.s) r)) with s := st' }
        (fL st' v) := by
  let x := input st st.s
  have hmem : ∀ w, w ∈ st'.gaveUp ↔ w ∈ st.gaveUp ∨ w = r := fun w => by rw [hst']; exact mem_union_single _ _ _
  -- The step: the lease's VM refused, if pending.
  have hcases : Told st' st.chanClosed v x («host_session::sGiveUp» x r) ∧ Ans x («host_session::sGiveUp» x r) ∧
      (r = v → («host_session::vmOfLease» («host_session::sGiveUp» x r).s r).lease ≠ .LPending) := by
    unfold «host_session::sGiveUp»
    dsimp only
    split
    · rename_i hc
      simp only [Bool.and_eq_true, decide_eq_true_eq] at hc
      obtain ⟨hid0, hp⟩ := hc
      have hid : vmIdOf x.s r ∈ vmIds x.s ∧ (Quint.Map.get x.s.vms (vmIdOf x.s r)).ref = r :=
        (hI.finds.entries.cases r).resolve_left (by have : 0 ≤ vmIdOf st.s r := hid0; omega)
      have hp' : (Quint.Map.get x.s.vms (vmIdOf x.s r)).lease = .LPending := hp
      unfold «host_session::refuseLease»
      refine ⟨told_answer st' st.chanClosed v x _ (.LFailed .FGivenUp) _ (.ToldFailed .FGivenUp) hI.finds
        hid.1 (by decide) (alpha_failed _ _) (fun _ => rfl) (fun hv => ?_), ans_lease x _ _ _ hid.1 hp', fun _ => ?_⟩
      · -- The view's lease, pending, given up: it may be told failed as given up.
        rw [hid.2] at hv; subst hv
        have hgu : r ∈ st'.gaveUp := (hmem r).mpr (.inr rfl)
        rw [A_def, vmOfLease_eq _ _ hid0, hp']
        simp [«by_lease_session::may_toJob», hid0, hgu]
      · -- Its lease failed now.
        have hsk := skel_updVm x (vmIdOf x.s r) (fun y => { y with lease := .LFailed .FGivenUp }) (mem_vmIds hid.1)
          (fun _ => rfl) (fun _ => rfl)
        have hidv := hsk.vmIdOf r
        show («host_session::vmOfLease» («host_session::updVm» x _ _).s r).lease ≠ _
        rw [vmOfLease_eq _ _ (by rw [hidv]; exact hid0), hidv]
        show (Quint.Map.get (Quint.Map.setBy x.s.vms _ _) _).lease ≠ _
        rw [Quint.Map.get_setBy_self]; simp
    · rename_i hc
      refine ⟨Told.refl _ _ _ _, Ans.refl _, fun hv => ?_⟩
      -- Not pending, as its lease was asked, so it has a VM.
      subst hv
      have hid0 : 0 ≤ vmIdOf x.s r := hI.asked.mp hra
      simp only [Bool.and_eq_true, decide_eq_true_eq, not_and] at hc
      rw [vmOfLease_eq _ _ hid0]
      exact hc hid0
  obtain ⟨hT, hA, hpend⟩ := hcases
  obtain ⟨js, hpo⟩ := hA.posts
  obtain ⟨hst, hout⟩ := stepOnWith_calm st _ hA.chan hA.sent ⟨js, by rw [hpo]; rfl⟩
  have htj := stepOnWith_toJob st («host_session::sGiveUp» x r)
  have hidv : vmIdOf («host_session::sGiveUp» x r).s v = vmIdOf st.s v := hA.same.vmIdOf v
  have hs' : st'.s = («host_session::sGiveUp» x r).s := by rw [hst']
  have hc' : st'.chanClosed = st.chanClosed := by rw [hst']
  refine ⟨?_, check_of v (K0 := A st' st.s st.chanClosed v) ?_ ?_⟩
  · refine hI.keepIds (by rw [hs']; exact hA.same) (by rw [hs', hA.nextId]; exact Int.le_refl _)
      hjob (fun hgv => ?_) (by rw [hs', hA.lost, hA.ending]; exact hI.lost)
      (fun h => by rw [hs'] at h; rw [hc']; exact hI.closed (hA.closed ▸ h))
      (fun h => by rw [hs'] at h; rw [hc']; exact hI.peerClosed (hA.peerClosed ▸ h))
      (fun h => by rw [hs'] at h; rw [hc']; exact hI.rejected (hA.rejected ▸ h))
      (fun req h => by rw [hs'] at h ⊢; exact (hA.same.mem _).mpr (hI.pendingOk req (hA.pending req h)))
      (fun req h => by rw [hs'] at h ⊢; exact (hA.same.mem _).mpr (hI.rejectedOk req (hA.rejected ▸ h)))
      (by rw [hst']; exact hI.own)
    rw [hs']
    rcases (hmem v).mp hgv with hgv | hgv
    · -- Given up before: answered before, and so still.
      have hb := hI.gaveUp hgv
      by_cases hw : 0 ≤ vmIdOf st.s v
      · rw [vmOfLease_eq _ v (by rw [hidv]; exact hw), hidv]
        rw [vmOfLease_eq _ v hw] at hb
        rcases hA.lease (vmIdOf st.s v) with h | h
        · rw [h]; exact hb
        · exact absurd h hb
      · rw [vmOfLease_none _ v (by rw [hidv]; omega)]
        rw [vmOfLease_none _ v (by omega)] at hb; exact hb
    · -- Given up now.
      subst hgv
      exact hpend rfl
  · show Quint.List.foldl (stepOnWith st _).out.toHost _ _ = _
    rw [hout]; rfl
  · show Quint.List.foldl (stepOnWith st _).out.toJob _ _ = _
    rw [htj]
    have hf := hT.fold rfl
    rw [show A st' x.s st.chanClosed v = A st' st.s st.chanClosed v from rfl] at hf
    rw [hf, show fL st' v = A st' st'.s st'.chanClosed v from rfl, hs', hc']

/-! ## Leasing a VM -/

/-- A session with VM `n` made anew, of a fresh lease `r`, entered under it: lease `r`'s VM is `n`, every
other lease's as it was, and each found as before. -/
theorem finds_new {s s' : Session} {n r v : Int} (hf : Finds s v) (hr0 : 0 ≤ r) (hn : n ∉ vmIds s)
    (hids : ∀ w, w ∈ vmIds s' ↔ w ∈ vmIds s ∨ w = n)
    (hr : ∀ w, (Quint.Map.get s'.vms w).ref = if w = n then r else (Quint.Map.get s.vms w).ref)
    (hi : s'.ids = Quint.Map.put s.ids r n) (hfresh : ∀ w ∈ vmIds s, (Quint.Map.get s.vms w).ref ≠ r) :
    (∀ q, vmIdOf s' q = if q = r then n else vmIdOf s q) ∧ Finds s' v := by
  have hn' : n ∈ vmIds s' := (hids n).mpr (.inr rfl)
  have hnr : (Quint.Map.get s'.vms n).ref = r := by rw [hr, ite_eq_left rfl]
  -- An old entry names a VM of `s`, so not `n`; `r` has none, as no VM is of it.
  have hrn : r ∉ s.ids := fun h => hfresh _ (hf.entries r h).1 (hf.entries r h).2
  have hold : ∀ q ∈ s.ids, q ≠ r ∧ Quint.Map.get s'.ids q = Quint.Map.get s.ids q ∧ Quint.Map.get s.ids q ≠ n :=
    fun q hq => have e : q ≠ r := fun e => hrn (e ▸ hq)
      ⟨e, by rw [hi, Quint.Map.get_put_of_ne _ (Ne.symm e)], fun h => hn (h ▸ (hf.entries q hq).1)⟩
  have hq : ∀ q, vmIdOf s' q = if q = r then n else vmIdOf s q := fun q => by
    by_cases e : q = r
    · have hg : Quint.Map.get s'.ids r = n := by rw [hi, Quint.Map.get_put_self]
      rw [ite_eq_left e, e, vmIdOf_of_mem (by rw [hi, Quint.Map.mem_put]; exact .inl rfl) (by rw [hg]; exact hn'), hg]
    · rw [ite_eq_right e]
      by_cases hq : q ∈ s.ids
      · obtain ⟨-, hg, -⟩ := hold q hq
        have hm := (hf.entries q hq).1
        rw [vmIdOf_of_mem hq hm, vmIdOf_of_mem (by rw [hi, Quint.Map.mem_put]; exact .inr hq)
          (by rw [hg]; exact (hids _).mpr (.inl hm)), hg]
      · rw [vmIdOf_of_not_mem hq, vmIdOf_of_not_mem (by rw [hi, Quint.Map.mem_put]; exact fun h => h.elim e hq)]
  refine ⟨hq, fun q hq' => ?_, fun w hw => ?_, fun w hw he => ?_⟩
  · rw [hi, Quint.Map.mem_put] at hq'
    rcases hq' with e | hq'
    · rw [e, show Quint.Map.get s'.ids r = n by rw [hi, Quint.Map.get_put_self]]; exact ⟨hn', hnr⟩
    · obtain ⟨-, hg, hgn⟩ := hold q hq'
      obtain ⟨hm, hrq⟩ := hf.entries q hq'
      rw [hg]; exact ⟨(hids _).mpr (.inl hm), by rw [hr, ite_eq_right hgn]; exact hrq⟩
  · rw [hr]; split
    · exact hr0
    · exact hf.refs w (((hids w).mp hw).resolve_right ‹_›)
  · rw [hq]
    by_cases hwn : w = n
    · rw [hwn, hnr] at he
      rw [ite_eq_left he.symm, hwn]
    · rw [hr, ite_eq_right hwn] at he
      have hw' := ((hids w).mp hw).resolve_right hwn
      rw [ite_eq_right fun (e : v = r) => hfresh w hw' (he.trans e)]; exact hf.unique w hw' he

/-- Leasing `r`, fresh: VM `nextId` made, of it, ended at once if the session is closing, and asked of the
host, or failed. -/
theorem lease_holds (st : SessionState) {job job' : JobRequestsState} (v : Int) (hI : InvL st job v)
    (r : Int) (hr0 : 0 ≤ r) (hjob : ∀ w, w ∈ job'.asked ↔ w ∈ job.asked ∨ w = r)
    (hfr : ∀ w ∈ vmIds st.s, (Quint.Map.get st.s.vms w).ref ≠ r) :
    InvL (stepOnWith st («host_session::request» (leasePre (input' («session_component::withNext» st.s) st.chanClosed) r)
      (.LeaseReq st.s.nextId) (.Lease st.s.nextId))).s job' v ∧
    Check v (if r = v then { fL st v with asked := true } else fL st v)
      (stepOnWith st («host_session::request» (leasePre (input' («session_component::withNext» st.s) st.chanClosed) r)
        (.LeaseReq st.s.nextId) (.Lease st.s.nextId)))
      (fL (stepOnWith st («host_session::request» (leasePre (input' («session_component::withNext» st.s) st.chanClosed) r)
        (.LeaseReq st.s.nextId) (.Lease st.s.nextId))).s v) := by
  let x := input' («session_component::withNext» st.s) st.chanClosed
  let n := st.s.nextId
  obtain ⟨mv, hw, hk, hg⟩ := withNext_eq st.s
  have hxn : x.s.nextId = n := by show («session_component::withNext» st.s).nextId = _; rw [hw]
  -- The VM made: `n`, of lease `r`, pending, not ended.
  let st1 := «host_session::updVm»
    { x with s := { x.s with ids := Quint.Map.put x.s.ids r x.s.nextId, nextId := x.s.nextId + 1 } } x.s.nextId
    (fun _ => { «host_session::noVm» with ref := r })
  have hpre : leasePre x r = if st1.s.peerClosed then
      «host_session::markExited» st1 x.s.nextId («host_session::closedExit» st1.s) true else st1 := rfl
  have hget1 : ∀ k, Quint.Map.get st1.s.vms k =
      if n = k then { «host_session::noVm» with ref := r } else Quint.Map.get st.s.vms k := fun k => by
    show Quint.Map.get (Quint.Map.setBy («session_component::withNext» st.s).vms x.s.nextId _) k = _
    rw [Quint.Map.get_setBy, hxn]
    split
    · rfl
    · rename_i hne; rw [hw]; exact hg k (Ne.symm hne)
  have hkeys1 : ∀ k, k ∈ st1.s.vms ↔ k ∈ st.s.vms ∨ k = n := fun k => by
    show k ∈ Quint.Map.setBy («session_component::withNext» st.s).vms x.s.nextId _ ↔ _
    rw [Quint.Map.mem_setBy, hxn, hw]
    exact ⟨fun h => h.elim .inr ((hk k).mp), fun h => h.elim (fun h => .inr ((hk k).mpr (.inl h))) .inl⟩
  have hn1 : st1.s.nextId = n + 1 := by show x.s.nextId + 1 = _; rw [hxn]
  have hn0 := hI.nextIdNonneg
  have hnin : n ∉ vmIds st.s := fun h => by have := ((mem_vmIds_iff _ _).mp h).2.2; omega
  have hids1 : ∀ w, w ∈ vmIds st1.s ↔ w ∈ vmIds st.s ∨ w = n := fun w => by
    rw [mem_vmIds_iff, mem_vmIds_iff, hkeys1, hn1]
    constructor
    · rintro ⟨h | h, h0, hlt⟩
      · by_cases e : w = n
        · exact .inr e
        · exact .inl ⟨h, h0, by omega⟩
      · exact .inr h
    · rintro (⟨h, h0, hlt⟩ | h)
      · exact ⟨.inl h, h0, by omega⟩
      · exact ⟨.inr h, by omega, by omega⟩
  have hr1 : ∀ w, (Quint.Map.get st1.s.vms w).ref = if w = n then r else (Quint.Map.get st.s.vms w).ref := fun w => by
    rw [hget1]; by_cases e : w = n
    · rw [ite_eq_left e.symm, ite_eq_left e]
    · rw [ite_eq_right (Ne.symm e), ite_eq_right e]
  have hi1 : st1.s.ids = Quint.Map.put st.s.ids r n := by
    show Quint.Map.put («session_component::withNext» st.s).ids r x.s.nextId = _; rw [hxn, hw]
  obtain ⟨hq1, hf1⟩ := finds_new hI.finds hr0 hnin hids1 hr1 hi1 hfr
  have hv1 := hq1 v
  -- The view's lease's VM before: none, if the lease is `r`.
  have hnone : r = v → vmIdOf st.s v = -1 := fun e =>
    (hI.finds.entries.cases v).resolve_right fun ⟨hm, he⟩ => hfr _ hm (he.trans e.symm)
  have hold : r ≠ v → 0 ≤ vmIdOf st.s v → vmIdOf st.s v ≠ n := fun _ h e => hnin (by
    rcases hI.finds.entries.cases v with h' | ⟨hm, _⟩
    · omega
    · rw [← e]; exact hm)
  have hst1 : st1.s.closed = st.s.closed ∧ st1.s.peerClosed = st.s.peerClosed ∧ st1.s.rejected = st.s.rejected ∧
      st1.s.pending = st.s.pending ∧ st1.s.ending = st.s.ending ∧ st1.s.lostReported = st.s.lostReported := by
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
    · show («session_component::withNext» st.s).closed = _; rw [hw]
    · show («session_component::withNext» st.s).peerClosed = _; rw [hw]
    · show («session_component::withNext» st.s).rejected = _; rw [hw]
    · show («session_component::withNext» st.s).pending = _; rw [hw]
    · show («session_component::withNext» st.s).ending = _; rw [hw]
    · show («session_component::withNext» st.s).lostReported = _; rw [hw]
  obtain ⟨h1, h2, h3, h4, h5, h6⟩ := hst1
  -- What the view saw then: the lease asked, if it is `r`, and nothing more.
  have hK1 : (if r = v then { fL st v with asked := true } else fL st v) = A st st1.s st.chanClosed v := by
    rw [show fL st v = A st st.s st.chanClosed v from rfl]
    by_cases e : r = v
    · have hx1 : vmIdOf st1.s v = n := by rw [hv1, ite_eq_left e.symm]
      have hx0 : vmIdOf st.s v = -1 := hnone e
      have hvm1 : «host_session::vmOfLease» st1.s v = { «host_session::noVm» with ref := r } := by
        rw [vmOfLease_eq _ v (by rw [hx1]; omega), hx1, hget1, ite_eq_left rfl]
      have hvm0 : «host_session::vmOfLease» st.s v = «host_session::noVm» := vmOfLease_none _ v (by rw [hx0]; omega)
      rw [ite_eq_left e, A_def, A_def, hvm1, hvm0, hx1, hx0, h5, h6]
      simp only [«host_session::noVm»]
      simp [show (0 : Int) ≤ n from hn0]
    · rw [ite_eq_right e]
      have hx : vmIdOf st1.s v = vmIdOf st.s v := by rw [hv1, ite_eq_right (Ne.symm e)]
      have hvm : ∀ h : 0 ≤ vmIdOf st.s v, Quint.Map.get st1.s.vms (vmIdOf st.s v) = Quint.Map.get st.s.vms (vmIdOf st.s v) :=
        fun h => by rw [hget1, ite_eq_right (Ne.symm (hold e h))]
      exact (A_congr hx (fun h => by rw [hvm h]; exact ⟨rfl, rfl⟩) h5 h6).symm
  -- Before asking the host: the VM ended at once, told, if the session is closing.
  have hTp : Told st st.chanClosed v st1 (leasePre x r) := by
    rw [hpre]; split
    · exact told_markExited st _ v st1 _ _ hf1
    · exact Told.refl _ _ _ _
  have hAp : Ans st1 (leasePre x r) := by
    rw [hpre]; split
    · exact ans_markExited _ _ _ _
    · exact Ans.refl _
  obtain ⟨hv, hn, he, hl, hc, hsent, hpend, hrej, hcl, hpc, hrc, o, ho, hpo⟩ :=
    request_spec (leasePre x r) (.LeaseReq n) (.Lease n)
  obtain ⟨js, hpo1⟩ := hAp.posts
  -- The session after: the VMs of `st1`.
  let q := «host_session::request» (leasePre x r) (.LeaseReq n) (.Lease n)
  have hidsq : ∀ w, w ∈ vmIds q.s ↔ w ∈ vmIds st1.s := fun w => by
    rw [mem_vmIds_iff, mem_vmIds_iff, hv, hn, ← mem_vmIds_iff, ← mem_vmIds_iff]; exact hAp.same.mem w
  have hrq : ∀ w, (Quint.Map.get q.s.vms w).ref = (Quint.Map.get st1.s.vms w).ref := fun w => by rw [hv]; exact hAp.same.ref w
  have hsq : SameVms q.s st1.s := ⟨hidsq, hrq, (request_ids _ _ _).trans hAp.same.ids⟩
  have hvq : vmIdOf q.s v = vmIdOf st1.s v := hsq.vmIdOf v
  have hcq : q.chanClosed = st.chanClosed := hc.trans hAp.chan
  obtain ⟨hss, hsc, hsg⟩ := stepOnWith_s st q
  have hown := stepOnWith_own st q js o (by rw [hpo, hpo1]; rfl)
  have hout := stepOnWith_toHost st q
  have htj := stepOnWith_toJob st q
  rw [hcq, Bool.and_not_self] at hout
  simp only [Bool.false_eq_true, ↓reduceIte, List.append_nil] at hout
  refine ⟨?_, check_of v (K0 := A st st1.s st.chanClosed v) ?_ ?_⟩
  · suffices H : ∀ st' : SessionState, st'.s = q.s → st'.chanClosed = st.chanClosed → st'.gaveUp = st.gaveUp →
        st'.own = st.own ++ o → InvL st' job' v from H _ hss (hsc.trans hcq) hsg hown
    intro st' hs' hc' hg' ho'
    obtain ⟨⟩ := st'
    simp only at hs' hc' hg' ho'
    subst hs' hc' hg' ho'
    exact {
      nextIdNonneg := by rw [hn, hAp.nextId, hn1]; omega
      finds := hf1.congr hsq
      asked := by
        rw [hjob, hvq, hv1]
        by_cases e : v = r
        · rw [ite_eq_left e]; exact ⟨fun _ => hn0, fun _ => .inr e⟩
        · rw [ite_eq_right e, ← hI.asked]; exact ⟨fun h => h.resolve_right e, .inl⟩
      gaveUp := fun hgv => by
        have hb := hI.gaveUp hgv
        have hvr : r ≠ v := fun e => by
          rw [vmOfLease_none _ v (by rw [hnone e]; omega)] at hb; exact hb rfl
        have hw0 : 0 ≤ vmIdOf st.s v := by
          by_contra h
          rw [vmOfLease_none _ v (by omega)] at hb; exact hb rfl
        rw [vmOfLease_eq _ v hw0] at hb
        rw [vmOfLease_eq _ v (by rw [hvq, hv1, ite_eq_right (Ne.symm hvr)]; exact hw0), hvq, hv1, ite_eq_right (Ne.symm hvr), hv]
        rcases hAp.lease (vmIdOf st.s v) with h | h
        · rw [h, hget1, ite_eq_right (Ne.symm (hold hvr hw0))]; exact hb
        · rw [hget1, ite_eq_right (Ne.symm (hold hvr hw0))] at h; exact absurd h hb
      lost := by rw [hl, he, hAp.lost, hAp.ending, h6, h5]; exact hI.lost
      closed := fun h => by
        rcases hcl h with h | h
        · rw [hAp.closed, h1] at h; exact hI.closed h
        · rw [hAp.chan] at h; exact h
      peerClosed := fun h => by
        rcases hpc h with h | h
        · rw [hAp.peerClosed, h2] at h; exact hI.peerClosed h
        · rw [hAp.chan] at h; exact h
      rejected := fun h => by
        rcases hrc h with h | h | h
        · rw [hAp.rejected, h3] at h; exact hI.rejected h
        · rw [hAp.peerClosed, h2] at h; exact hI.peerClosed h
        · rw [hAp.chan] at h; exact h
      pendingOk := fun req h => by
        rcases hpend req h with h | h
        · have := hAp.pending req h; rw [h4] at this
          exact (hidsq _).mpr ((hids1 _).mpr (.inl (hI.pendingOk req this)))
        · rw [h]; exact (hidsq _).mpr ((hids1 _).mpr (.inr rfl))
      rejectedOk := fun req h => by
        rcases hrej req h with h | h | h
        · rw [hAp.rejected, h3] at h; exact (hidsq _).mpr ((hids1 _).mpr (.inl (hI.rejectedOk req h)))
        · have := hAp.pending req h; rw [h4] at this
          exact (hidsq _).mpr ((hids1 _).mpr (.inl (hI.pendingOk req this)))
        · rw [h]; exact (hidsq _).mpr ((hids1 _).mpr (.inr rfl))
      own := hI.ownSettle ho }
  · -- The lease asked of the host only while the channel is open.
    rw [hK1, hout, hsent, hAp.sent, hAp.chan]
    refine host_msgs v _ _ (fun hne => ?_)
    split at hne
    · rename_i h; rw [A_def]; exact h.2
    · exact absurd rfl hne
  · rw [htj, hpo, jobsOf_session]
    have hf := hTp.fold rfl
    have hidspq : ∀ w, w ∈ vmIds q.s ↔ w ∈ vmIds (leasePre x r).s := fun w => by
      rw [mem_vmIds_iff, mem_vmIds_iff, hv, hn]
    rw [hf, show fL (stepOnWith st q).s v = A (stepOnWith st q).s q.s q.chanClosed v by rw [← hss, ← hsc]; rfl, hcq,
      A_same hsg ⟨hidspq, fun w => by rw [hv], request_ids _ _ _⟩ (fun w => by rw [hv]) (fun w => by rw [hv]) he hl]

theorem R_jobIn_holds : ∀ x0 x1 x2 x3 x4 x5 x6 x7 x8 x9, gen_view x9 = true →
    (∀ w, gen_view w = true → R_jobIn_h0 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 w = true) →
    R_jobIn x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 = true := by
  intro st job pool process wire m _ _ _ v hv h0
  have hI := (invL_iff _ _ _ _ _ _).mp (h0 v hv)
  have hv0 : 0 ≤ v := by simpa [gen_view, «by_lease::isView»] using hv
  unfold R_jobIn
  rw [Quint.implies_eq_true]
  intro hacc
  simp only [Bool.and_eq_true]
  -- The view's state after reading the job's request.
  generalize hk1 : Quint.List.foldl («by_lease::alpha_jobToSession» m v) _ _ = k1
  cases m with
  | SLease r =>
    simp only [«job_requests::accepts_jobIn», Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true',
      Quint.Set.mem_eq_decide, decide_eq_false_iff_not] at hacc
    obtain ⟨hr0, hra⟩ := hacc
    -- No VM is of the lease yet, as the job never asked for it.
    have hIr := (invL_iff _ _ _ _ _ _).mp (h0 r (by simp [gen_view, «by_lease::isView», hr0]))
    have hfr : ∀ w ∈ vmIds st.s, (Quint.Map.get st.s.vms w).ref ≠ r := fun w hw he =>
      hra (hIr.asked.mpr (by rw [← hIr.finds.unique w hw he]; exact ((mem_vmIds_iff _ _).mp hw).2.1))
    have hnid : («session_component::withNext» st.s).nextId = st.s.nextId := by
      unfold «session_component::withNext»; split <;> rfl
    have hrecv : «session_component::receive_jobIn» st (.SLease r) =
        stepOnWith st («host_session::request» (leasePre (input' («session_component::withNext» st.s) st.chanClosed) r)
          (.LeaseReq st.s.nextId) (.Lease st.s.nextId)) := by
      unfold «session_component::receive_jobIn»
      rw [stepOn_lease, ← hnid]
      rfl
    have hk : k1 = ⟨if r = v then { fL st v with asked := true } else fL st v, true⟩ := by
      rw [← hk1]
      by_cases e : r = v
      · subst e; simp [Quint.List.foldl, «by_lease::alpha_jobToSession», show ¬ r < 0 by omega,
          «by_lease_session::receive_jobIn», «by_lease_session::unchanged»]
      · simp [Quint.List.foldl, «by_lease::alpha_jobToSession», show ¬ r < 0 by omega, e]
    rw [hrecv, hk]
    obtain ⟨H1, H2⟩ := lease_holds st (job' := «job_requests::receive_jobIn» job (.SLease r)) v hI r hr0
      (fun w => mem_union_single _ _ _) hfr
    exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H1, rfl⟩, H2.1⟩, H2.2⟩
  | SGiveUp r =>
    simp only [«job_requests::accepts_jobIn», Bool.and_eq_true, Quint.Set.mem_eq_decide, decide_eq_true_eq] at hacc
    obtain ⟨st', hst'⟩ : ∃ st' : SessionState, st' =
        { st with s := («host_session::sGiveUp» (input st st.s) r).s,
                  gaveUp := Quint.Set.union st.gaveUp (Quint.Set.ofList [r]) } := ⟨_, rfl⟩
    have hrecv : «session_component::receive_jobIn» st (.SGiveUp r) =
        { (stepOnWith st («host_session::sGiveUp» (input st st.s) r)) with s := st' } := by
      unfold «session_component::receive_jobIn»
      rw [stepOn_eq st _ (by simp),
        show «host_session::sessionReceive» (input st st.s) (.SGiveUp r) = «host_session::sGiveUp» (input st st.s) r
          from rfl]
      obtain ⟨hst, -⟩ := stepOnWith_quiet' st st.s _ (quiet_sGiveUp (input st st.s) r)
      simp only [hst, hst']
    have hk : k1 = ⟨A st' st.s st.chanClosed v, true⟩ := by
      rw [← hk1, show fL st v = A st st.s st.chanClosed v from rfl, A_def, hst', A_def]
      by_cases e : r = v
      · subst e
        simp [Quint.List.foldl, «by_lease::alpha_jobToSession», show ¬ r < 0 by omega, «by_lease_session::receive_jobIn»,
          «by_lease_session::unchanged»]
      · by_cases hn : r < 0
        · simp [Quint.List.foldl, «by_lease::alpha_jobToSession», hn, «by_lease_session::receive_jobIn»,
            «by_lease_session::unchanged», Ne.symm e]
        · simp [Quint.List.foldl, «by_lease::alpha_jobToSession», hn, e, Ne.symm e]
    rw [hrecv, hk]
    obtain ⟨H1, H2⟩ := giveUp_holds st (job' := «job_requests::receive_jobIn» job (.SGiveUp r)) v hI rfl r hacc.1 st' hst'
    exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H1, rfl⟩, H2.1⟩, H2.2⟩
  | SDispose r =>
    have hrecv : «session_component::receive_jobIn» st (.SDispose r) =
        stepOnWith st («host_session::sDispose» (input st st.s) r) := by
      unfold «session_component::receive_jobIn»; rw [stepOn_eq st _ (by simp)]; rfl
    have hk : k1 = ⟨fL st v, true⟩ := by
      rw [← hk1]
      by_cases hn : r < 0
      · simp [Quint.List.foldl, «by_lease::alpha_jobToSession», hn, «by_lease_session::receive_jobIn»,
          «by_lease_session::unchanged»]
      · by_cases e : r = v
        · simp [Quint.List.foldl, «by_lease::alpha_jobToSession», e, «by_lease_session::receive_jobIn»,
            «by_lease_session::unchanged»]
        · simp [Quint.List.foldl, «by_lease::alpha_jobToSession», hn, e]
    rw [hrecv, hk]
    have hjob : («job_requests::receive_jobIn» job (.SDispose r)).asked = job.asked := by
      simp only [«job_requests::receive_jobIn»]; split <;> rfl
    unfold «host_session::sDispose»
    dsimp only
    split
    · -- Nothing to dispose of.
      obtain ⟨hst, hout⟩ := stepOnWith_quiet' st st.s _ (Quiet.rfl' (input st st.s))
      have htj := stepOnWith_toJob st (input st st.s)
      simp only [input] at hst hout htj ⊢
      refine ⟨by simp, ⟨⟨(invL_iff _ _ _ _ _ _).mpr (by rw [hst]; exact hI.ofJob hjob), trivial⟩, ?_⟩, ?_⟩ <;>
        simp [hout, htj, hst, jobsOf, Quint.List.foldl]
    · rename_i hg
      have hg' := Bool.eq_false_iff.mpr hg
      simp only [Bool.or_eq_false_iff] at hg'
      have hid0 : 0 ≤ «host_session::vmIdOf» (input st st.s).s r := by have := of_decide_eq_false hg'.1.1; omega
      have hid : «host_session::vmIdOf» st.s r ∈ vmIds st.s := (vmIdOf_mem st.s r).resolve_left (by
        intro h; rw [show (input st st.s).s = st.s from rfl, h] at hid0; omega)
      obtain ⟨H1, H2⟩ := request_holds st (job' := «job_requests::receive_jobIn» job (.SDispose r)) v hI hjob _ hid
        (fun y => { y with disposing := true }) (fun _ => rfl) (fun _ => rfl) (fun _ => rfl) (.DisposeReq _) rfl
        (.Dispose («host_session::vmIdOf» st.s r))
      exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H1, rfl⟩, H2.1⟩, H2.2⟩
  | SStop =>
    have hrecv : «session_component::receive_jobIn» st .SStop =
        stepOnWith st («host_session::end» (input st st.s) .Stopped) := by
      unfold «session_component::receive_jobIn»; rw [stepOn_eq st _ (by simp)]; rfl
    have hk : k1 = ⟨{ fL st v with stopped := (fL st v).stopped || !(fL st v).lostReported }, true⟩ := by
      rw [← hk1]
      simp [Quint.List.foldl, «by_lease::alpha_jobToSession», «by_lease_session::receive_jobIn»,
        «by_lease_session::stop», «by_lease_session::unchanged»]
    rw [hrecv, hk]
    have H := end_holds st .Stopped (job' := «job_requests::receive_jobIn» job .SStop) v hI rfl
      { fL st v with stopped := (fL st v).stopped || !(fL st v).lostReported } (K_stop hI) rfl
    exact ⟨rfl, ⟨⟨(invL_iff _ _ _ _ _ _).mpr H.1, rfl⟩, H.2.1⟩, H.2.2⟩
  | _ => simp [«job_requests::accepts_jobIn»] at hacc
