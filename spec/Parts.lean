/-! What `parts.mjs` puts before each module's proofs: a command that lets `simp` unfold the
definitions `quint_library` declared, and the tactic that proves a goal from them. -/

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
/-- `g` split on each variable of a sum or record type that namespace `ns` declares, and that the goal or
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
    let some (.inductInfo _) := (← getEnv).find? n | continue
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

/-- Unfolds every definition, splits the sums and records of namespace `ns` that are still mentioned,
instantiates the hypotheses of every view at each integer, splits every `if` and `match` on what is still
not known, and closes what is left, which is about sets and integers, with `grind`. Each hypothesis is simplified on its own:
`simp_all` would rewrite one with another, and could turn an instance into `True`, which `grind` then
lacks. -/
macro "parts_prove " ns:ident : tactic =>
  `(tactic| (
    intros
    try simp [Quint.List.foldl] at *
    all_goals parts_cases $ns
    all_goals parts_instantiate
    all_goals (try simp [Quint.List.foldl] at *)
    all_goals (repeat' split) <;> (try simp [Quint.List.foldl] at *)
    all_goals grind))
