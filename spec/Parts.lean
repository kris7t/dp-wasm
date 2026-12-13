/-! What `parts.mjs` puts before each module's proofs: a command that lets `simp` unfold the
definitions `quint_library` declared, and the tactic that proves a goal from them. -/

namespace Quint.Map

/-! What the Quint library says of maps but for the empty one, and one built from a list. -/

variable {κ ν : Type} [Ord κ] [Std.TransCmp (compare : κ → κ → Ordering)]

@[simp, grind .] theorem not_mem_empty (k : κ) : ¬ k ∈ (empty : Map κ ν) := Std.ExtTreeMap.not_mem_empty

@[simp, grind =] theorem ofList_nil : ofList ([] : List (κ × ν)) = empty := rfl

@[simp, grind =] theorem ofList_cons (p : κ × ν) (l : List (κ × ν)) :
    ofList (p :: l) = l.foldl (fun m q => put m q.1 q.2) (put empty p.1 p.2) := rfl

end Quint.Map

namespace Quint.List

/-- A fold with `&&` from `true` is `all`. -/
theorem foldl_and {α : Type} (p : α → Bool) (l : _root_.List α) : ∀ b,
    Quint.List.foldl l b (fun b x => b && p x) = (b && l.all p) := by
  induction l with
  | nil => intro b; simp [Quint.List.foldl]
  | cons y l ih => intro b; simp only [Quint.List.foldl, _root_.List.foldl] at ih ⊢; rw [ih]; simp [Bool.and_assoc]

/-- A fold with `||` from `false` is `any`. -/
theorem foldl_or {α : Type} (p : α → Bool) (l : _root_.List α) : ∀ b,
    Quint.List.foldl l b (fun b x => b || p x) = (b || l.any p) := by
  induction l with
  | nil => intro b; simp [Quint.List.foldl]
  | cons y l ih => intro b; simp only [Quint.List.foldl, _root_.List.foldl] at ih ⊢; rw [ih]; simp [Bool.or_assoc]

/-- A fold seen through `π`, along an invariant `I` of its states: if each step changes what `π` sees only
on the elements `p` holds of, and there as `g` does, then `π` of the fold is `g`'s fold over those elements. -/
theorem foldl_view {α β γ : Type} {f : β → α → β} {π : β → γ} {g : γ → α → γ} {I : β → Prop} (p : α → Bool)
    (l : _root_.List α) (hI : ∀ b, ∀ a ∈ l, I b → I (f b a))
    (h : ∀ b, ∀ a ∈ l, I b → π (f b a) = if p a then g (π b) a else π b) :
    ∀ b, I b → π (Quint.List.foldl l b f) = (l.filter p).foldl g (π b) := by
  induction l with
  | nil => intro b _; rfl
  | cons a l ih =>
    intro b hb
    simp only [Quint.List.foldl, _root_.List.foldl] at ih ⊢
    rw [ih (fun b a' ha' => hI b a' (.tail _ ha')) (fun b a' ha' => h b a' (.tail _ ha')) _ (hI b a (.head _) hb),
      h b a (.head _) hb, _root_.List.filter_cons]
    cases p a <;> rfl

end Quint.List

/-! A fold over, or an append of, a list chosen by an `if` (what a step sends, when it may send nothing),
and membership in a set chosen by one (the ids a step confirms), is the `if` of the folds: `simp` then computes each branch's, and `split` decides the `if` once. -/

@[simp] theorem List.foldl_ite {α β : Type} (f : β → α → β) (b : β) (c : Prop) [Decidable c]
    (l₁ l₂ : List α) : List.foldl f b (if c then l₁ else l₂) = if c then List.foldl f b l₁ else List.foldl f b l₂ := by
  split <;> rfl

@[simp] theorem List.append_ite {α : Type} (l : List α) (c : Prop) [Decidable c] (l₁ l₂ : List α) :
    l ++ (if c then l₁ else l₂) = if c then l ++ l₁ else l ++ l₂ := by
  split <;> rfl

@[simp] theorem List.ite_append {α : Type} (l : List α) (c : Prop) [Decidable c] (l₁ l₂ : List α) :
    (if c then l₁ else l₂) ++ l = if c then l₁ ++ l else l₂ ++ l := by
  split <;> rfl

/-- A fold whose step ignores each element (what α tells a view nothing of) is its start. -/
@[simp] theorem List.foldl_ignore {α β : Type} (b : β) (l : List α) : List.foldl (fun a _ => a) b l = b := by
  induction l generalizing b <;> simp_all

@[simp] theorem List.map_ite {α β : Type} (f : α → β) (c : Prop) [Decidable c] (l₁ l₂ : List α) :
    List.map f (if c then l₁ else l₂) = if c then List.map f l₁ else List.map f l₂ := by
  split <;> rfl

@[simp] theorem List.cons_ite {α : Type} (x : α) (c : Prop) [Decidable c] (l₁ l₂ : List α) :
    x :: (if c then l₁ else l₂) = if c then x :: l₁ else x :: l₂ := by
  split <;> rfl

@[simp] theorem List.mem_ite {α : Type} (x : α) (c : Prop) [Decidable c] (l₁ l₂ : List α) :
    x ∈ (if c then l₁ else l₂) ↔ if c then x ∈ l₁ else x ∈ l₂ := by
  split <;> rfl

@[simp] theorem Std.ExtTreeSet.mem_ite {α : Type} {cmp : α → α → Ordering} [Std.TransCmp cmp] (x : α)
    (c : Prop) [Decidable c] (s t : Std.ExtTreeSet α cmp) :
    x ∈ (if c then s else t) ↔ if c then x ∈ s else x ∈ t := by
  split <;> rfl

open Lean Elab Command in
/-- Marks every definition directly in namespace `ns` that this file declared `simp`, so that `simp`
unfolds it: the parts' definitions and the goals, not the instances of their types, nor what Lean derives
for each type in a namespace of its own. -/
elab "parts_simp_defs " ns:ident : command => do
  let env ← getEnv
  for (n, ci) in env.constants.map₂.toList do
    if n.getPrefix == ns.getId && !n.isInternalDetail && (env.getProjectionFnInfo? n).isNone
        && !(Meta.isInstanceCore env n) && ci matches .defnInfo _ then
      try elabCommand (← `(attribute [simp] $(mkIdent n):ident)) catch _ => pure ()

open Lean Meta in
/-- `g` split on each variable of a sum (not an enumeration) or record type that namespace `ns` declares, and that the goal or
another hypothesis mentions, and on the payloads and fields that splitting introduces, until none is left:
the integers a proof needs views of are then variables. -/
partial def partsCases (ns : Name) (g : MVarId) : MetaM (List MVarId) := g.withContext do
  let lctx ← getLCtx
  let target ← instantiateMVars (← g.getType)
  for d in lctx do
    if d.isImplementationDetail then continue
    let used := target.containsFVar d.fvarId || lctx.any fun e =>
      e.fvarId != d.fvarId && !e.isImplementationDetail && e.type.containsFVar d.fvarId
    if !used then continue
    let .const n _ := (← instantiateMVars d.type).getAppFn | continue
    if n.getPrefix != ns then continue
    let some (.inductInfo iv) := (← getEnv).find? n | continue
    -- An enumeration: a `match` on it, if any, is left to `split`, which splits it where it matters.
    let env ← getEnv
    let enum := iv.ctors.length > 1 && iv.ctors.all fun c =>
      match env.find? c with
      | some (.ctorInfo ci) => ci.numFields == 0
      | _ => false
    if enum then continue
    let subs ← g.cases d.fvarId
    return (← subs.toList.mapM fun s => partsCases ns s.mvarId).flatten
  return [g]

open Lean Elab Tactic in
/-- Splits every variable of a sum or record type of namespace `ns`, as `partsCases` does. -/
elab "parts_cases " ns:ident : tactic => do
  let gs ← getGoals
  setGoals (← gs.mapM (fun g => partsCases ns.getId g)).flatten

open Lean Meta Elab Tactic in
/-- Instantiates each hypothesis about every integer at each integer variable: the views a proof may
need, as `grind` instantiates no hypothesis whose only pattern is the bound variable. -/
elab "parts_instantiate" : tactic => do
  let mut out := []
  for g in ← getGoals do
    let g' ← g.withContext do
      let lctx ← getLCtx
      let ints := lctx.foldl (init := #[]) fun acc d =>
        if !d.isImplementationDetail && d.type.isConstOf ``Int then acc.push d.toExpr else acc
      let mut g := g
      for d in lctx do
        if d.isImplementationDetail then continue
        let .forallE _ (.const ``Int _) _ _ := (← instantiateMVars d.type) | continue
        for i in ints do
          let p := mkApp d.toExpr i
          let (_, g2) ← (← g.assert `inst (← inferType p) p).intro1P
          g := g2
      pure g
    out := out ++ [g']
  setGoals out

open Lean Meta Elab Tactic in
/-- Instantiates each hypothesis about every view at the view `v` alone (and at the hypothesis that `v`
is one), and drops the hypotheses about every view: a component's invariant at its own view is what most steps need, and every other instance
only slows `grind` down. -/
elab "parts_at_view " v:term : tactic => do
  let mut out := []
  for g in ← getGoals do
    let g' ← g.withContext do
      let ve ← Term.elabTerm v none
      let vt ← inferType ve
      let mut g := g
      let mut views := #[]
      for d in ← getLCtx do
        if d.isImplementationDetail then continue
        let .forallE _ dom _ _ := (← instantiateMVars d.type) | continue
        if !(← isDefEq dom vt) then continue
        views := views.push d.fvarId
        let mut p := mkApp d.toExpr ve
        -- And to a hypothesis that `v` is a view, if the instance asks for one.
        if let .forallE _ dom _ _ := (← whnfR (← inferType p)) then
          if let some h ← (← getLCtx).findDeclM? fun e => do
              if !e.isImplementationDetail && (← isDefEq e.type dom) then return some e else return none then
            p := mkApp p h.toExpr
        let (_, g2) ← (← g.assert `inst (← inferType p) p).intro1P
        g := g2
      for f in views do g ← g.clear f
      pure g
    out := out ++ [g']
  setGoals out

/-- What is left of a goal once the hypotheses it needs are in context: takes the goal's implication
and conjunction apart before anything else (unfolded, they would read as a disjunction), unfolds every
definition, splits the sums and records of namespace `ns` still mentioned, simplifies the goal with the
hypotheses (`simp [*]`: a step about another VM leaves the view as it was, and what it tells the view is
decided), and closes the case with one `grind`; where that fails, splits the goal's conjunction, each
conjunct on every `if` and `match`, and closes each with `grind`. The hypotheses themselves are only ever
simplified on their own: `simp_all` rewrites them with one another, and can leave only a fragment of the
invariant's instance, without the facts `grind` then needs. -/
macro "parts_finish " ns:ident : tactic =>
  `(tactic| (
    try simp only [Quint.implies_eq_true, Bool.and_eq_true]
    intros
    try simp [Quint.List.foldl, Quint.implies_eq_true] at *
    all_goals parts_cases $ns
    all_goals (try simp [Quint.List.foldl, Quint.implies_eq_true] at *)
    all_goals intros
    all_goals (try simp [Quint.List.foldl, *])
    all_goals (first
      | grind
      | (repeat' apply And.intro
         all_goals (try simp [Quint.List.foldl, *])
         all_goals (repeat' split) <;> (try simp [Quint.List.foldl] at *)
         all_goals grind))))

/-- The proof from the invariant at the goal's view `v` alone. -/
macro "parts_prove_view " ns:ident v:ident : tactic =>
  `(tactic| (
    parts_at_view $v
    parts_finish $ns))

/-- The proof from the invariant at every integer in sight: unfolds every definition, splits the sums and
records of namespace `ns` that are still mentioned, instantiates the hypotheses of every view at each
integer, splits every `if` and `match` on what is still not known, and closes what is left, which is about
sets and integers, with `grind`. Each hypothesis is simplified on its own: `simp_all` would rewrite one with
another, and could turn an instance into `True`, which `grind` then lacks. -/
macro "parts_prove_all " ns:ident : tactic =>
  `(tactic| (
    intros
    try simp [Quint.List.foldl] at *
    all_goals parts_cases $ns
    all_goals parts_instantiate
    all_goals (try simp [Quint.List.foldl] at *)
    all_goals (repeat' split) <;> (try simp [Quint.List.foldl] at *)
    all_goals grind))

/-- A goal at view `v`: from the invariant at `v`, else at every integer in sight. -/
macro "parts_prove " ns:ident v:ident : tactic =>
  `(tactic| first | parts_prove_view $ns $v | parts_prove_all $ns)
