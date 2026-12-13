/-! `O_sent_sessionToJob` of `O_JobPort_by_lease`, by hand: a batch of failed requests (`JRejected`) is a
list of any length, which both the observer and the abstraction fold over. Seen from view `v`, the
concrete observer steps once per entry about `v` (`fold_concrete`), and so does the abstract observer's
reading of the part of the batch about `v` (`fold_abstract`), as answering and telling a VM's end commute.
`parts.mjs` puts this after the module's definitions. -/

/-- What an entry of a batch does to the abstract observer of view `v`. -/
def absStep (v : Int) (k : ByLeaseJobPortState) (x : Rejection) : ByLeaseJobPortState :=
  match x with
  | .RFailed f => if f.id = v then { «by_lease_job_port::answer» k with rejected := true } else k
  | .RExited e => if e.id = v then { «by_lease_job_port::exit» k with rejected := true } else k

/-- An entry about no negative lease steps the concrete observer as `absStep` steps its view. -/
theorem step_concrete (v : Int) (o : JobPortState) (x : Rejection) (h : 0 ≤ «messages::rejectionRef» x) :
    «by_lease::f_JobPort» («job_port_observer::rejection» o x) v = absStep v («by_lease::f_JobPort» o v) x := by
  -- The entry's lease answered, or its VM ended, and the batch marked: about the view, or not at all.
  cases x with
  | RFailed f =>
    have hr : ¬ f.id < 0 := Int.not_lt.mpr h
    simp only [«job_port_observer::rejection», «job_port_observer::answer», hr, decide_false, Bool.false_eq_true,
      ↓reduceIte, absStep]
    by_cases hv : f.id = v
    · subst hv
      simp only [«by_lease::f_JobPort», «job_port_observer::add», «by_lease_job_port::answer», ↓reduceIte,
        Quint.Set.mem_eq_decide, Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton, or_true,
        decide_true]
      split <;> rename_i hc <;> simp only [Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton,
        or_true, decide_true, ByLeaseJobPortState.mk.injEq, true_and, and_true]
      · simp only [Bool.or_eq_true, decide_eq_true_eq, Bool.not_eq_eq_eq_not, Bool.not_true,
          decide_eq_false_iff_not] at hc
        rcases hc with hc | hc <;> simp [hc]
      · simp only [Bool.or_eq_true, Bool.not_eq_true', decide_eq_true_eq, not_or,
          decide_eq_false_iff_not] at hc
        simp [hc.1, hc.2]
    · simp only [hv, ↓reduceIte, «by_lease::f_JobPort», «job_port_observer::add», Quint.Set.mem_eq_decide,
        Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton, Ne.symm hv, or_false]
      split <;> simp only [Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton, Ne.symm hv, or_false]
  | RExited e =>
    have hr : ¬ e.id < 0 := Int.not_lt.mpr h
    simp only [«job_port_observer::rejection», «job_port_observer::exit», hr, decide_false, Bool.false_eq_true,
      ↓reduceIte, absStep]
    by_cases hv : e.id = v
    · subst hv
      simp only [«by_lease::f_JobPort», «job_port_observer::add», «by_lease_job_port::exit», ↓reduceIte,
        Quint.Set.mem_eq_decide, Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton, or_true,
        decide_true]
      split <;> rename_i hc <;> simp only [Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton,
        or_true, decide_true, ByLeaseJobPortState.mk.injEq, true_and, and_true]
      · simp only [Bool.or_eq_true, decide_eq_true_eq, Bool.not_eq_eq_eq_not, Bool.not_true,
          decide_eq_false_iff_not] at hc
        rcases hc with hc | hc <;> simp [hc]
      · simp only [Bool.or_eq_true, Bool.not_eq_true', decide_eq_true_eq, not_or,
          decide_eq_false_iff_not] at hc
        simp [hc.1, hc.2]
    · simp only [hv, ↓reduceIte, «by_lease::f_JobPort», «job_port_observer::add», Quint.Set.mem_eq_decide,
        Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton, Ne.symm hv, or_false]
      split <;> simp only [Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton, Ne.symm hv, or_false]

/-- So does a batch of them. -/
theorem fold_concrete (v : Int) : ∀ (l : List Rejection) (o : JobPortState),
    (∀ x ∈ l, 0 ≤ «messages::rejectionRef» x) →
    «by_lease::f_JobPort» (l.foldl «job_port_observer::rejection» o) v
      = l.foldl (absStep v) («by_lease::f_JobPort» o v)
  | [], _, _ => rfl
  | x :: l, o, h => by
    simp only [List.foldl]
    rw [fold_concrete v l _ (fun y hy => h y (List.mem_cons_of_mem _ hy)),
      step_concrete v o x (h x List.mem_cons_self)]

theorem add_nonneg {s : Std.ExtTreeSet Int compare} {r : Int} (hs : ∀ y ∈ s, 0 ≤ y) (hr : 0 ≤ r) :
    ∀ y ∈ «job_port_observer::add» s r, 0 ≤ y := by
  intro y hy
  simp only [«job_port_observer::add», Quint.Set.mem_union, Quint.Set.mem_ofList, List.mem_singleton] at hy
  rcases hy with hy | rfl
  · exact hs y hy
  · exact hr

/-- An entry about no negative lease keeps the invariant: every set holds no negative lease. -/
theorem fold_inv (v : Int) : ∀ (l : List Rejection) (o : JobPortState),
    (∀ x ∈ l, 0 ≤ «messages::rejectionRef» x) → «by_lease::inv_JobPort» o v = true →
    «by_lease::inv_JobPort» (l.foldl «job_port_observer::rejection» o) v = true
  | [], _, _, hi => hi
  | x :: l, o, h, hi => by
    simp only [List.foldl]
    apply fold_inv v l _ (fun y hy => h y (List.mem_cons_of_mem _ hy))
    have hx := h x List.mem_cons_self
    -- The entry's lease joins the leases answered, or ended, and failed, and maybe breached: none negative.
    unfold «by_lease::inv_JobPort» at hi ⊢
    simp only [Bool.and_eq_true, Quint.Set.forall_eq_true, decide_eq_true_eq] at hi ⊢
    obtain ⟨⟨⟨ha, he⟩, hrj⟩, hb⟩ := hi
    cases x with
    | RFailed f =>
      have hr : ¬ f.id < 0 := Int.not_lt.mpr hx
      simp only [«job_port_observer::rejection», «job_port_observer::answer», hr, decide_false, Bool.false_eq_true,
        ↓reduceIte]
      exact ⟨⟨⟨add_nonneg ha hx, he⟩, add_nonneg hrj hx⟩, by split; exacts [add_nonneg hb hx, hb]⟩
    | RExited e =>
      have hr : ¬ e.id < 0 := Int.not_lt.mpr hx
      simp only [«job_port_observer::rejection», «job_port_observer::exit», hr, decide_false, Bool.false_eq_true,
        ↓reduceIte]
      exact ⟨⟨⟨ha, add_nonneg he hx⟩, add_nonneg hrj hx⟩, by split; exacts [add_nonneg hb hx, hb]⟩


local notation "aAnswer" => «by_lease_job_port::answer»
local notation "aExit" => «by_lease_job_port::exit»

/-- How `alpha_sessionToJob` gathers the part of a batch about view `v`. -/
def mineStep (v : Int) (acc : LeaseRejections) (x : Rejection) : LeaseRejections :=
  match x with
  | .RFailed f => if decide (f.id = v) = true then { acc with leases := acc.leases ++ [f.failure] } else acc
  | .RExited e => if decide (e.id = v) = true then { acc with exits := acc.exits ++ [e.reason] } else acc

/-- The abstract observer reading the part `acc` of a batch about its view: the leases answered, then
the ends of their VMs, and the batch marked; nothing, if there is no such part. -/
def readPart (acc : LeaseRejections) (k : ByLeaseJobPortState) : ByLeaseJobPortState :=
  if acc.leases.length + acc.exits.length = 0 then k
  else { acc.exits.foldl (fun y _ => aExit y) (acc.leases.foldl (fun y _ => aAnswer y) k) with rejected := true }

/-- Answering a lease and telling its VM's end commute: each marks its own fact, and a breach if repeated or
not asked. -/
theorem answer_exit (k : ByLeaseJobPortState) : aAnswer (aExit k) = aExit (aAnswer k) := by
  cases k
  simp only [«by_lease_job_port::answer», «by_lease_job_port::exit»]
  congr 1
  simp only [Bool.or_comm, Bool.or_left_comm, Bool.or_self]

theorem answer_exits (es : List Reason) : ∀ k, aAnswer (es.foldl (fun y _ => aExit y) k)
    = es.foldl (fun y _ => aExit y) (aAnswer k) := by
  induction es with
  | nil => intro; rfl
  | cons _ _ ih => intro k; simp only [List.foldl]; rw [ih, answer_exit]

theorem answer_marked (k : ByLeaseJobPortState) :
    aAnswer { k with rejected := true } = { aAnswer k with rejected := true } := by cases k; simp

theorem exit_marked (k : ByLeaseJobPortState) :
    aExit { k with rejected := true } = { aExit k with rejected := true } := by cases k; simp

theorem marked_marked (k : ByLeaseJobPortState) :
    { { k with rejected := true } with rejected := true } = { k with rejected := true } := rfl

theorem exits_marked (es : List Reason) : ∀ k, es.foldl (fun y _ => aExit y) { k with rejected := true }
    = { es.foldl (fun y _ => aExit y) k with rejected := true } := by
  induction es with
  | nil => intro; rfl
  | cons _ _ ih => intro k; simp only [List.foldl]; rw [exit_marked, ih]

/-- An entry of a batch reads as `absStep` reads it. -/
theorem step_abstract (v : Int) (acc : LeaseRejections) (k : ByLeaseJobPortState) (x : Rejection) :
    readPart (mineStep v acc x) k = absStep v (readPart acc k) x := by
  cases x with
  | RFailed f =>
    by_cases h : f.id = v
    · simp only [mineStep, absStep, readPart, h, decide_true, ite_true, List.foldl_append, List.foldl,
        List.length_append, List.length_cons, List.length_nil]
      by_cases e : acc.leases.length + acc.exits.length = 0
      · have hl : acc.leases = [] := List.eq_nil_of_length_eq_zero (by omega)
        have he : acc.exits = [] := List.eq_nil_of_length_eq_zero (by omega)
        simp [hl, he]
      · simp only [e, ite_false, show ¬ (acc.leases.length + 1 + acc.exits.length = 0) by omega]
        rw [answer_marked, ← answer_exits, marked_marked]
    · simp [mineStep, absStep, h]
  | RExited x =>
    by_cases h : x.id = v
    · simp only [mineStep, absStep, readPart, h, decide_true, ite_true, List.foldl_append, List.foldl,
        List.length_append, List.length_cons, List.length_nil]
      by_cases e : acc.leases.length + acc.exits.length = 0
      · have hl : acc.leases = [] := List.eq_nil_of_length_eq_zero (by omega)
        have he : acc.exits = [] := List.eq_nil_of_length_eq_zero (by omega)
        simp [hl, he]
      · simp only [e, ite_false, show ¬ (acc.leases.length + (acc.exits.length + 1) = 0) by omega]
        rw [exit_marked, marked_marked]
    · simp [mineStep, absStep, h]

/-- So does a batch. -/
theorem fold_abstract (v : Int) : ∀ (l : List Rejection) (acc : LeaseRejections) (k : ByLeaseJobPortState),
    readPart (l.foldl (mineStep v) acc) k = l.foldl (absStep v) (readPart acc k)
  | [], _, _ => rfl
  | x :: l, acc, k => by
    simp only [List.foldl]
    rw [fold_abstract v l, step_abstract]


local notation "ref" => «messages::rejectionRef»

/-- A fold with `||` is `any`. -/
theorem foldl_or {α : Type} (p : α → Bool) (l : List α) : ∀ b,
    Quint.List.foldl l b (fun b x => b || p x) = (b || l.any p) := by
  induction l with
  | nil => intro b; simp
  | cons y l ih => intro b; simp [ih, Bool.or_assoc]

/-- A batch with no negative lease has none. -/
theorem none_negative (l : List Rejection) (h : ¬ «messages::anyNegative» l = true) :
    ∀ x ∈ l, 0 ≤ ref x := by
  unfold «messages::anyNegative» at h
  rw [foldl_or] at h
  simp only [Bool.false_or, Bool.not_eq_true] at h
  intro x hx
  have := List.any_eq_false.mp h x hx
  simp only [decide_eq_true_eq] at this
  omega

/-- What α tells view `v` of a batch with no negative lease: the part about `v`, if any. -/
theorem alpha_rejected (l : List Rejection) (v : Int) (h : ¬ «messages::anyNegative» l = true) :
    «by_lease::alpha_sessionToJob» (.JRejected l) v =
      (if decide (Quint.List.length (l.foldl (mineStep v) ⟨[], []⟩).leases
          + Quint.List.length (l.foldl (mineStep v) ⟨[], []⟩).exits = 0) = true then []
       else [.ToldRejected (l.foldl (mineStep v) ⟨[], []⟩)]) := by
  unfold «by_lease::alpha_sessionToJob»
  simp only [h, Bool.false_eq_true, ↓reduceIte]
  rfl

/-- The abstract observer reads that part as `readPart` does. -/
theorem read_part (m : LeaseRejections) (k : ByLeaseJobPortState) :
    Quint.List.foldl
        (if decide (Quint.List.length m.leases + Quint.List.length m.exits = 0) = true then []
         else [.ToldRejected m]) k (fun k x => «by_lease_job_port::sent_sessionToJob» k x)
      = readPart m k := by
  unfold readPart
  have iff : Quint.List.length m.leases + Quint.List.length m.exits = 0
      ↔ m.leases.length + m.exits.length = 0 := by
    rw [Quint.List.length_eq, Quint.List.length_eq]; omega
  by_cases e : m.leases.length + m.exits.length = 0
  · rw [decide_eq_true (iff.mpr e)]; simp only [↓reduceIte, e]; rfl
  · rw [decide_eq_false (fun h => e (iff.mp h))]; simp only [Bool.false_eq_true, ↓reduceIte, e]; rfl

theorem readPart_empty (k : ByLeaseJobPortState) : readPart ⟨[], []⟩ k = k := rfl

/-- `fold_concrete` and `fold_inv`, of the fold as the observer writes it. -/
theorem fold_concrete' (v : Int) (l : List Rejection) (o : JobPortState) (h : ∀ x ∈ l, 0 ≤ ref x) :
    «by_lease::f_JobPort» (Quint.List.foldl l o fun y x => «job_port_observer::rejection» y x) v
      = l.foldl (absStep v) («by_lease::f_JobPort» o v) := fold_concrete v l o h

theorem fold_inv' (v : Int) (l : List Rejection) (o : JobPortState) (h : ∀ x ∈ l, 0 ≤ ref x)
    (hi : «by_lease::inv_JobPort» o v = true) :
    «by_lease::inv_JobPort» (Quint.List.foldl l o fun y x => «job_port_observer::rejection» y x) v = true :=
  fold_inv v l o h hi

theorem O_sent_sessionToJob_holds : ∀ x0 x1 x2 x3 x4 x5, gen_view x5 = true →
    (∀ w, gen_view w = true → O_sent_sessionToJob_h0 x0 x1 x2 x3 x4 x5 w = true) →
    O_sent_sessionToJob x0 x1 x2 x3 x4 x5 = true := by
  intro e m1 m m3 m4 v hv h0
  cases m
  case JRejected l =>
    have hi : «by_lease::inv_JobPort» e v = true := h0 v hv
    unfold O_sent_sessionToJob
    simp only [«job_port_observer::sent_sessionToJob», «job_port_observer::rejections»]
    by_cases hn : «messages::anyNegative» l = true
    · unfold «by_lease::alpha_sessionToJob»
      simp only [hn, ↓reduceIte]
      simp_all
    · simp only [hn, Bool.false_eq_true, ↓reduceIte]
      rw [alpha_rejected l v hn, read_part, fold_abstract, readPart_empty,
        fold_concrete' v l e (none_negative l hn), fold_inv' v l e (none_negative l hn) hi]
      simp
  all_goals parts_prove O_JobPort_by_lease v

