// Generates the Quint modules of the obligations of verifying the system by
// parts, for parts indexed by lease (see "Reducing over leases" in
// docs/formal-verification.md). Each obligation comes in two variants:
// - concrete: `N` leases, numbered 0 .. N-1 by the framework (no part sees
//   the numbers);
// - abstract: the representative lease `i`, every other lease summarised.
//   In R, a step about another lease runs the part's step on an entry
//   picked from its universe, keeps the shared state, and drops the entry
//   and the outputs about that lease; a global step combines `i`'s effect
//   with any effect the others may give. In S, messages about other leases
//   don't appear at all: every part's rule for them changes only that
//   lease's entry, so they are stutters of what the abstract keeps.
//
// Templates: $g shared state, $e entry, $m message, $v event, $k fair step,
// $f effect, $a and $b effects, $r a result; in a component's witnesses, $c
// and $d its contract's shared state and entry.

/** Substitutes the template's variables, each parenthesized. */
export function sub(template, vars) {
  return template.replace(/\$([a-z])/g, (whole, name) => {
    if (!(name in vars)) throw new Error(`${template}: no $${name} here`);
    return `(${vars[name]})`;
  });
}

const entries = (object) => Object.entries(object ?? {});

/** A part's entry: none (one dummy) if it isn't indexed. */
export const entryOf = (part) =>
  part.entry ?? { type: "bool", init: "false", universe: "Set(false)" };

/** A component's effects: none (an or of nothing) if it declares none. */
const effectsOf = (c) =>
  c.effects ?? { type: "bool", zero: "false", plus: "$a or $b", universe: "Set(false, true)" };

/** A Quint module's text: its variables, with an action helper that keeps those it doesn't set. */
class Module {
  constructor(name, imports) {
    this.name = name;
    this.lines = [`module ${name} {`];
    for (const i of imports) this.lines.push(`  import ${i}.* from "../../../${i}"`);
    this.vars = [];
  }
  line(text = "") {
    this.lines.push(text === "" ? "" : `  ${text}`);
  }
  variable(name, type) {
    this.vars.push(name);
    this.line(`var ${name}: ${type}`);
  }
  /** `all { v' = ..., ... }`, keeping the variables not in `set`. */
  assign(set) {
    for (const v of Object.keys(set)) {
      if (!this.vars.includes(v)) throw new Error(`no variable ${v}`);
    }
    const parts = this.vars.map((v) => `${v}' = ${v in set ? set[v] : v}`);
    return `all {\n      ${parts.join(",\n      ")},\n    }`;
  }
  text() {
    return [...this.lines, "}", ""].join("\n");
  }
}

/**
 * How a variant holds entries: a map from lease numbers (concrete), or the
 * entry of lease `i` alone (abstract, where the only lease named is "i").
 */
function variant(abstract) {
  return {
    abstract,
    mapType: (t) => (abstract ? t : `int -> ${t}`),
    init: (e) => (abstract ? e : `LEASES.mapBy(_ => ${e})`),
    get: (name, x) => (abstract ? name : `${name}.get(${x})`),
    set: (name, x, value) => (abstract ? value : `${name}.set(${x}, ${value})`),
    /** `body(x)` for every lease named: all of them, or `i`. */
    forall: (body) => (abstract ? body("i") : `LEASES.forall(x => ${body("x")})`),
    mapAll: (body) => (abstract ? body("i") : `LEASES.mapBy(x => ${body("x")})`),
  };
}

/** Helpers to run contract `k` (prefix `a`) as a monitor of its output port `q`. */
function monitorHelpers(mod, k, q) {
  const p = k.out[q];
  const e = entryOf(k);
  if (p.may !== undefined) {
    const may = sub(p.may, { g: "g", e: "acc.e", m: "m" });
    const sent = sub(p.sent, { e: "acc.e", m: "m" });
    mod.line(
      `pure def a_${q}_ok(g: ${k.shared.type}, e: ${e.type}, outs: List[${p.type}]): bool =`,
    );
    mod.line(
      `  outs.foldl({ e: e, ok: true }, (acc, m) => { e: ${sent}, ok: acc.ok and ${may} }).ok`,
    );
    mod.line(`pure def a_${q}_sent(e: ${e.type}, outs: List[${p.type}]): ${e.type} =`);
    mod.line(`  outs.foldl(e, (x, m) => ${sub(p.sent, { e: "x", m: "m" })})`);
  } else {
    mod.line(
      `pure def a_${q}_ok(g: ${k.shared.type}, e: ${e.type}, outs: List[${p.type}]): bool =`,
    );
    mod.line(`  outs.length() == 0`);
    mod.line(`pure def a_${q}_sent(e: ${e.type}, outs: List[${p.type}]): ${e.type} = e`);
  }
  if (p.mayGlobal !== undefined) {
    const may = sub(p.mayGlobal, { g: "acc.g", m: "m" });
    const sent = sub(p.sentGlobal, { g: "acc.g", m: "m" });
    mod.line(`pure def a_${q}_okG(g: ${k.shared.type}, outs: List[${p.type}]): bool =`);
    mod.line(
      `  outs.foldl({ g: g, ok: true }, (acc, m) => { g: ${sent}, ok: acc.ok and ${may} }).ok`,
    );
    mod.line(
      `pure def a_${q}_sentG(g: ${k.shared.type}, outs: List[${p.type}]): ${k.shared.type} =`,
    );
    mod.line(`  outs.foldl(g, (x, m) => ${sub(p.sentGlobal, { g: "x", m: "m" })})`);
  } else {
    mod.line(`pure def a_${q}_okG(g: ${k.shared.type}, outs: List[${p.type}]): bool =`);
    mod.line(`  outs.length() == 0`);
    mod.line(
      `pure def a_${q}_sentG(g: ${k.shared.type}, outs: List[${p.type}]): ${k.shared.type} = g`,
    );
  }
}

/** Contract `k` (shared `g`, entry `e`): each fair step about a lease is enabled while pending, by messages it may send. */
function wellFormedAbout(k, g, e) {
  const pr = k.progress;
  if (pr?.steps === undefined) return "true";
  const ports = Object.keys(pr.answers ?? {});
  const answers = (q) => sub(pr.answers[q], { g, e, k: "k" });
  const some = ports.map((q) => `${answers(q)} != Set()`).join(" or ") || "false";
  const legal =
    ports
      .map((q) => `${answers(q)}.forall(m => ${sub(k.out[q].may, { g, e, m: "m" })})`)
      .join(" and ") || "true";
  return `${pr.steps}.forall(k => ${sub(pr.pending, { g, e, k: "k" })} implies ((${some}) and ${legal}))`;
}

function wellFormedGlobal(k, g) {
  const pr = k.progress;
  if (pr?.globalSteps === undefined) return "true";
  const ports = Object.keys(pr.globalAnswers ?? {});
  const answers = (q) => sub(pr.globalAnswers[q], { g, k: "k" });
  const some = ports.map((q) => `${answers(q)} != Set()`).join(" or ") || "false";
  const legal =
    ports
      .map((q) => `${answers(q)}.forall(m => ${sub(k.out[q].mayGlobal, { g, m: "m" })})`)
      .join(" and ") || "true";
  return `${pr.globalSteps}.forall(k => ${sub(pr.globalPending, { g, k: "k" })} implies ((${some}) and ${legal}))`;
}

/** The monoid laws of a component's effects, checked exhaustively over their universe. */
function monoidLaws(f) {
  const plus = (a, b) => sub(f.plus, { a, b });
  return (
    `${f.universe}.forall(a => ${f.universe}.forall(b => ${f.universe}.contains(${plus("a", "b")}) and ` +
    `${plus("a", "b")} == ${plus("b", "a")} and ` +
    `${f.universe}.forall(c => ${plus(plus("a", "b"), "c")} == ${plus("a", plus("b", "c"))}))) and ` +
    `${f.universe}.forall(a => ${plus(f.zero, "a")} == a) and ${f.universe}.contains(${f.zero})`
  );
}

// ---------------------------------------------------------------------------
// R: a component and one of its contracts, with its assumptions

export function componentModule(m, cName, aName, abstract) {
  const V = variant(abstract);
  const c = m.components[cName];
  const k = m.contracts[aName];
  const name = `R_${cName}_${aName}${abstract ? "_abstract" : ""}`;
  const assumptions = Object.entries(c.assumes).map(([port, a]) => [port, m.assumptions[a]]);
  const imports = new Set([
    ...(m.modules?.vocabulary ?? []),
    c.module,
    k.module,
    ...assumptions.map(([, a]) => a.module),
    ...(c.properties?.module === undefined ? [] : [c.properties.module]),
  ]);
  const mod = new Module(name, imports);
  if (!abstract) {
    for (const [constant, type] of entries(m.constants)) mod.line(`const ${constant}: ${type}`);
    mod.line(`pure val LEASES = ${m.constants?.N === undefined ? "Set(0)" : "0.to(N - 1)"}`);
  }
  mod.line();
  const ce = entryOf(c);
  const ke = entryOf(k);
  const fx = effectsOf(c);
  mod.variable("gen_cg", c.shared.type);
  mod.variable("gen_ce", V.mapType(ce.type));
  mod.variable("gen_ag", k.shared.type);
  mod.variable("gen_ae", V.mapType(ke.type));
  for (const [port, a] of assumptions) {
    mod.variable(`gen_eg_${port}`, a.shared.type);
    mod.variable(`gen_ee_${port}`, V.mapType(entryOf(a).type));
  }
  mod.variable("gen_broke", "bool");
  mod.line(`val vars = (${mod.vars.join(", ")})`);
  mod.line();
  const init = {
    gen_cg: c.shared.init,
    gen_ce: V.init(ce.init),
    gen_ag: k.shared.init,
    gen_ae: V.init(ke.init),
    gen_broke: "false",
  };
  for (const [port, a] of assumptions) {
    init[`gen_eg_${port}`] = a.shared.init;
    init[`gen_ee_${port}`] = V.init(entryOf(a).init);
  }
  mod.line(`action init = ${mod.assign(init)}`);
  const outPorts = Object.keys(c.out ?? {}).filter((q) => k.out?.[q] !== undefined);
  for (const q of outPorts) monitorHelpers(mod, k, q);
  // An assumption that observes an output port of the component sees what it sends there.
  for (const [port, a] of assumptions) {
    const ae = entryOf(a);
    for (const [q, t] of entries(a.observes)) {
      const type = c.out[q].type;
      mod.line(`pure def e_${port}_${q}_seen(e: ${ae.type}, outs: List[${type}]): ${ae.type} =`);
      mod.line(
        `  outs.foldl(e, (x, m) => ${t.about === undefined ? "x" : sub(t.about, { e: "x", m: "m" })})`,
      );
      mod.line(
        `pure def e_${port}_${q}_seenG(g: ${a.shared.type}, outs: List[${type}]): ${a.shared.type} =`,
      );
      mod.line(
        `  outs.foldl(g, (x, m) => ${t.global === undefined ? "x" : sub(t.global, { g: "x", m: "m" })})`,
      );
    }
  }
  const running = sub(c.running, { g: "gen_cg" });
  const inU = (u, x) => `${u}.contains(${x})`;

  /**
   * What the component's outputs do to the contract's and the assumptions'
   * monitors: `outs(x)` gives the lease outputs about lease `x` per port, or
   * null if they are about another lease (dropped); `globs` the global ones.
   * `ag` and the entries start from `start`.
   */
  const outputs = (leases, globs, start) => {
    const set = { ...start };
    let ag = set.gen_ag ?? "gen_ag";
    const ok = [];
    for (const q of outPorts) {
      for (const [x, outs] of leases) {
        const e = set[`ae:${x}`] ?? V.get("gen_ae", x);
        ok.push(`a_${q}_ok(${ag}, ${e}, ${outs(q)})`);
        set[`ae:${x}`] = `a_${q}_sent(${e}, ${outs(q)})`;
      }
      ok.push(`a_${q}_okG(${ag}, ${globs(q)})`);
      ag = `a_${q}_sentG(${ag}, ${globs(q)})`;
    }
    set.gen_ag = ag;
    for (const [port, a] of assumptions) {
      for (const q of Object.keys(a.observes ?? {})) {
        for (const [x, outs] of leases) {
          const e = set[`ee_${port}:${x}`] ?? V.get(`gen_ee_${port}`, x);
          set[`ee_${port}:${x}`] = `e_${port}_${q}_seen(${e}, ${outs(q)})`;
        }
        const g = set[`gen_eg_${port}`] ?? `gen_eg_${port}`;
        set[`gen_eg_${port}`] = `e_${port}_${q}_seenG(${g}, ${globs(q)})`;
      }
    }
    return { set, ok };
  };

  /**
   * Folds the per-lease updates (`ae:x`, `ee_p:x`) of `set` into the
   * variables: of lease `x` alone, or of every lease if `all` (written in
   * terms of `x`, concrete).
   */
  const finish = (set, broke, all = false) => {
    const out = {};
    const perLease = {};
    for (const [key, value] of Object.entries(set)) {
      const at = key.indexOf(":");
      if (at < 0) out[key] = value;
      else {
        const [v, x] = [key.slice(0, at), key.slice(at + 1)];
        (perLease[v] ??= []).push([x, value]);
      }
    }
    for (const [v, updates] of Object.entries(perLease)) {
      const name = `gen_${v}`;
      const value = updates[updates.length - 1][1];
      if (abstract) out[name] = value;
      else if (all) out[name] = `LEASES.mapBy(x => ${value})`;
      else out[name] = V.set(name, updates[0][0], value);
    }
    out.gen_broke = `(gen_broke or not(${broke.length === 0 ? "true" : broke.join(" and ")}))`;
    return out;
  };

  const actions = [];
  const leaseNames = abstract ? ["i"] : ["x"];
  const fair = ["true"];

  // A step about a lease: a message read, or an event of the lease.
  const aboutStep = (x, other, r, startSet) => {
    const set = { ...startSet, gen_cg: `${r}.g` };
    const broke = [];
    if (other) broke.push(inU(ce.universe, `${r}.e`));
    const leases = other ? [] : [[x, (q) => `${r}.out_${q}`]];
    const o = outputs(leases, (q) => `${r}.glob_${q}`, set);
    return finish(o.set, [...broke, ...o.ok]);
  };
  for (const [port, p] of entries(c.in)) {
    const a = m.assumptions[c.assumes[port]];
    const aE = entryOf(a);
    const kin = k.in?.[port];
    if (p.about !== undefined && a.may !== undefined) {
      // About lease `i` (abstract), or any lease (concrete).
      const x = abstract ? "i" : "x";
      const head = abstract ? "" : "nondet x = LEASES.oneOf()\n    ";
      const e = V.get(`gen_ee_${port}`, x);
      const start = {
        [`ee_${port}:${x}`]: sub(a.sent, { e, m: "m" }),
      };
      if (kin?.about !== undefined)
        start[`ae:${x}`] = sub(kin.about, { e: V.get("gen_ae", x), m: "m" });
      const set = aboutStep(x, false, "r", start);
      set.gen_ce = V.set("gen_ce", x, "r.e");
      mod.line(`action c_${port}_about = all {`);
      mod.line(`  ${running},`);
      mod.line(
        `  ${head}nondet m = ${a.universe}.filter(m => ${sub(a.may, { g: `gen_eg_${port}`, e, m: "m" })}).oneOf()`,
      );
      mod.line(`  val r = ${sub(p.about, { g: "gen_cg", e: V.get("gen_ce", x), m: "m" })}`);
      mod.line(`  ${mod.assign(set)},`);
      mod.line(`}`);
      actions.push(`c_${port}_about`);
      if (abstract) {
        // About another lease: an entry picked for it, of the component and of the assumption.
        const set2 = aboutStep("other", true, "r", {});
        mod.line(`action c_${port}_other = all {`);
        mod.line(`  ${running},`);
        mod.line(`  nondet ee = ${aE.universe}.oneOf()`);
        mod.line(
          `  nondet m = ${a.universe}.filter(m => ${sub(a.may, { g: `gen_eg_${port}`, e: "ee", m: "m" })}).oneOf()`,
        );
        mod.line(`  nondet ce = ${ce.universe}.oneOf()`);
        mod.line(`  val r = ${sub(p.about, { g: "gen_cg", e: "ce", m: "m" })}`);
        mod.line(`  ${mod.assign(set2)},`);
        mod.line(`}`);
        actions.push(`c_${port}_other`);
      }
    }
    if (p.each !== undefined && a.mayGlobal !== undefined) {
      globalStep(`c_${port}_global`, {
        binder: `nondet m = ${a.globalUniverse}.filter(m => ${sub(a.mayGlobal, { g: `gen_eg_${port}`, m: "m" })}).oneOf()`,
        each: (e) => sub(p.each, { g: "gen_cg", e, m: "m" }),
        after: (f) => sub(p.after, { g: "gen_cg", m: "m", f }),
        start: {
          [`gen_eg_${port}`]: sub(a.sentGlobal, { g: `gen_eg_${port}`, m: "m" }),
          ...(kin?.global === undefined
            ? {}
            : { gen_ag: sub(kin.global, { g: "gen_ag", m: "m" }) }),
        },
      });
    }
  }

  // Events of a lease.
  if (c.events !== undefined) {
    const x = abstract ? "i" : "x";
    const params = abstract ? "v" : "x, v";
    mod.line(`action c_event_of(${params}) = all {`);
    mod.line(`  ${running},`);
    mod.line(
      `  nondet r = ${sub(c.events.step, { g: "gen_cg", e: V.get("gen_ce", x), v: "v" })}.oneOf()`,
    );
    const set = aboutStep(x, false, "r", {});
    set.gen_ce = V.set("gen_ce", x, "r.e");
    mod.line(`  ${mod.assign(set)},`);
    mod.line(`}`);
    mod.line(
      abstract
        ? `action c_event = { nondet v = ${c.events.all}.oneOf() c_event_of(v) }`
        : `action c_event = { nondet x = LEASES.oneOf() nondet v = ${c.events.all}.oneOf() c_event_of(x, v) }`,
    );
    actions.push("c_event");
    const fairV = `${c.events.all}.filter(v => ${sub(c.events.fair, { v: "v" })})`;
    fair.push(
      abstract
        ? `${fairV}.forall(v => weakFair(c_event_of(v), vars))`
        : `LEASES.forall(x => ${fairV}.forall(v => weakFair(c_event_of(x, v), vars)))`,
    );
    if (abstract) {
      const set2 = aboutStep("other", true, "r", {});
      mod.line(`action c_event_other = all {`);
      mod.line(`  ${running},`);
      mod.line(`  nondet ce = ${ce.universe}.oneOf()`);
      mod.line(`  nondet v = ${c.events.all}.oneOf()`);
      mod.line(`  nondet r = ${sub(c.events.step, { g: "gen_cg", e: "ce", v: "v" })}.oneOf()`);
      mod.line(`  ${mod.assign(set2)},`);
      mod.line(`}`);
      actions.push("c_event_other");
    }
  }

  // Global events.
  if (c.globalEvents !== undefined) {
    const ge = c.globalEvents;
    mod.line(
      `pure def c_global_guard(g: ${c.shared.type}, v) = ${sub(ge.guard, { g: "g", v: "v" })}`,
    );
    globalStep("c_global_event_of", {
      param: "v",
      guard: `c_global_guard(gen_cg, v)`,
      each: (e) => sub(ge.each, { g: "gen_cg", e, v: "v" }),
      after: (f) => sub(ge.after, { g: "gen_cg", v: "v", f }),
      start: {},
      fairness: `${ge.all}.filter(v => ${sub(ge.fair, { v: "v" })})`,
    });
    mod.line(`action c_global_event = { nondet v = ${ge.all}.oneOf() c_global_event_of(v) }`);
    actions.push("c_global_event");
  }

  /** A global step: every lease's part, combined, then the shared part. */
  function globalStep(actionName, { param, guard, binder, each, after, start, fairness }) {
    const head =
      param === undefined
        ? `action ${actionName} = all {`
        : `action ${actionName}(${param}) = all {`;
    mod.line(head);
    mod.line(`  ${running},`);
    if (guard !== undefined) mod.line(`  ${guard},`);
    if (binder !== undefined) mod.line(`  ${binder}`);
    const broke = [];
    let leases;
    if (abstract) {
      mod.line(`  val ri = ${each("gen_ce")}`);
      mod.line(`  val base = ${ce.universe}.map(e => ${each("e")}.f)`);
      mod.line(
        `  val closure = range(0, ${fx.universe}.size()).foldl(Set(${fx.zero}), (acc, _) => acc.union(tuples(acc, base).map(((a, b)) => ${sub(fx.plus, { a: "a", b: "b" })})))`,
      );
      mod.line(`  nondet fo = closure.oneOf()`);
      mod.line(`  val aft = ${after(sub(fx.plus, { a: "ri.f", b: "fo" }))}`);
      broke.push(`${ce.universe}.forall(e => ${inU(ce.universe, `${each("e")}.e`)})`);
      leases = [["i", (q) => `ri.out_${q}`]];
    } else {
      mod.line(`  val rs = LEASES.mapBy(x => ${each("gen_ce.get(x)")})`);
      mod.line(
        `  val aft = ${after(`LEASES.fold(${fx.zero}, (acc, x) => ${sub(fx.plus, { a: "acc", b: "rs.get(x).f" })})`)}`,
      );
      leases = [["x", (q) => `rs.get(x).out_${q}`]];
    }
    const set = {
      ...start,
      gen_cg: "aft.g",
      gen_ce: abstract ? "ri.e" : "LEASES.mapBy(x => rs.get(x).e)",
    };
    // Lease outputs: checked and recorded per lease (all leases, concrete).
    const o = outputs(leases, (q) => `aft.glob_${q}`, set);
    const done = finish(o.set, [], !abstract);
    const okAll = abstract
      ? o.ok
      : o.ok.map((t) => (t.includes("rs.get(x)") ? `LEASES.forall(x => ${t})` : t));
    done.gen_broke = `(gen_broke or not(${[...broke, ...okAll].join(" and ") || "true"}))`;
    mod.line(`  ${mod.assign(done)},`);
    mod.line(`}`);
    if (param === undefined) actions.push(actionName);
    if (fairness !== undefined) {
      fair.push(`${fairness}.forall(v => weakFair(${actionName}(v), vars))`);
    }
  }

  const finals = [
    sub(c.final, { g: "gen_cg" }),
    ...assumptions.map(([port, a]) => sub(a.final, { g: `gen_eg_${port}` })),
  ];
  mod.line(`/** Every part may stop here: nothing more happens. */`);
  mod.line(`action finished = all { ${finals.join(", ")}, ${mod.assign({})} }`);
  actions.push("finished");
  mod.line(`action step = any { ${actions.join(", ")} }`);
  mod.line();

  // R: nothing sent that the contract doesn't allow; whenever the environment
  // may send, the component reads; the contract's fair steps are enabled
  // while pending; the effects are a commutative monoid; entries stay in
  // their universes.
  const accepts = [];
  for (const [port, p] of entries(c.in)) {
    const a = m.assumptions[c.assumes[port]];
    const may = [];
    if (a.may !== undefined) {
      may.push(
        V.abstract
          ? `${entryOf(a).universe}.exists(ee => ${a.universe}.exists(m => ${sub(a.may, { g: `gen_eg_${port}`, e: "ee", m: "m" })}))`
          : `LEASES.exists(x => ${a.universe}.exists(m => ${sub(a.may, { g: `gen_eg_${port}`, e: `gen_ee_${port}.get(x)`, m: "m" })}))`,
      );
    }
    if (a.mayGlobal !== undefined) {
      may.push(
        `${a.globalUniverse}.exists(m => ${sub(a.mayGlobal, { g: `gen_eg_${port}`, m: "m" })})`,
      );
    }
    if (may.length > 0) accepts.push(`((${may.join(" or ")}) implies ${running})`);
    void p;
  }
  const universes = [
    V.forall((x) => inU(ce.universe, V.get("gen_ce", x))),
    V.forall((x) => inU(ke.universe, V.get("gen_ae", x))),
  ];
  const r = [
    "not(gen_broke)",
    ...accepts,
    V.forall((x) => wellFormedAbout(k, "gen_ag", V.get("gen_ae", x))),
    wellFormedGlobal(k, "gen_ag"),
    monoidLaws(fx),
    ...universes,
  ];
  mod.line(`val R = and { ${r.join(", ")} }`);
  const local = entries(c.properties?.invariants).map(([, t]) =>
    V.forall((x) => sub(t, { g: "gen_cg", e: V.get("gen_ce", x) })),
  );
  mod.line(`val L = and { true, ${local.join(", ")} }`);

  // P: under the component's own fairness (its fair events), each of the
  // contract's fair steps is taken.
  mod.line(`temporal fairness = and { ${fair.join(", ")} }`);
  const progress = [];
  if (k.progress?.steps !== undefined) {
    progress.push(
      V.forall((x) => {
        const pending = sub(k.progress.pending, { g: "gen_ag", e: V.get("gen_ae", x), k: "k" });
        return `${k.progress.steps}.forall(k => (${pending}).leadsTo(not(${pending})))`;
      }),
    );
  }
  if (k.progress?.globalSteps !== undefined) {
    const pending = sub(k.progress.globalPending, { g: "gen_ag", k: "k" });
    progress.push(`${k.progress.globalSteps}.forall(k => (${pending}).leadsTo(not(${pending})))`);
  }
  if (progress.length > 0) mod.line(`temporal P = fairness implies and { ${progress.join(", ")} }`);
  mod.line(`temporal noDeadEnd = always(enabled(step))`);
  mod.line(`temporal fairnessSatisfiable = not(fairness)`);
  const witnesses = entries(c.properties?.witnesses);
  for (const [w, t] of witnesses) {
    mod.line(
      `val W_${w} = ${V.forall((x) => sub(t, { g: "gen_cg", e: V.get("gen_ce", x), c: "gen_ag", d: V.get("gen_ae", x) }))}`,
    );
  }
  void leaseNames;

  const id = `${cName}/${aName}`;
  const checks = [
    { name: `R:${id}`, invariant: "R" },
    { name: `L:${cName}`, invariant: "L" },
    ...(progress.length === 0 ? [] : [{ name: `P:${id}`, temporal: "P" }]),
    { name: `V:${id}:noDeadEnd`, temporal: "noDeadEnd" },
    { name: `V:${id}:fairness`, temporal: "fairnessSatisfiable", expect: "violation" },
    ...witnesses.map(([w]) => ({ name: `W:${id}:${w}`, invariant: `W_${w}`, expect: "violation" })),
  ];
  return { name, text: mod.text(), checks, abstract };
}

// ---------------------------------------------------------------------------
// S: the contracts composed, with the assumptions and observers

export function systemModule(m, prefix, abstract) {
  const V = variant(abstract);
  const name = `S_${prefix}${abstract ? "_abstract" : ""}`;
  const contracts = entries(m.contracts);
  const observers = entries(m.observers);
  // Which assumption monitors each link, at its reader: that of the component refining the reader.
  const assumed = new Map();
  for (const c of Object.values(m.components ?? {})) {
    for (const contract of c.contracts) {
      for (const [port, a] of entries(c.assumes)) {
        for (const [link, l] of entries(m.links)) {
          if (l.to === `${contract}.${port}`) assumed.set(link, m.assumptions[a]);
        }
      }
    }
  }
  const imports = new Set([
    ...(m.modules?.vocabulary ?? []),
    ...contracts.map(([, k]) => k.module),
    ...[...assumed.values()].map((a) => a.module),
    ...observers.map(([, o]) => o.module),
  ]);
  const mod = new Module(name, imports);
  if (!abstract) {
    for (const [constant, type] of entries(m.constants)) mod.line(`const ${constant}: ${type}`);
    mod.line(`pure val LEASES = ${m.constants?.N === undefined ? "Set(0)" : "0.to(N - 1)"}`);
  }
  mod.line(`/** A message on a link: about lease \`to\`, or global (-1). */`);
  const linkOf = (part, dir, port) =>
    entries(m.links).find(([, l]) => l[dir === "out" ? "from" : "to"] === `${part}.${port}`)[0];
  const typeOf = (link) => {
    const [part, port] = m.links[link].from.split(".");
    return m.contracts[part].out[port].type;
  };
  for (const [k, c] of contracts) {
    mod.variable(`gen_p_${k}_g`, c.shared.type);
    mod.variable(`gen_p_${k}_e`, V.mapType(entryOf(c).type));
  }
  for (const link of Object.keys(m.links ?? {})) {
    mod.variable(`gen_l_${link}`, `List[{ to: int, m: ${typeOf(link)} }]`);
  }
  for (const [link, a] of assumed) {
    mod.variable(`gen_m_${link}_g`, a.shared.type);
    mod.variable(`gen_m_${link}_e`, V.mapType(entryOf(a).type));
    mod.variable(`gen_broke_${link}`, "bool");
  }
  for (const [o, ob] of observers) {
    mod.variable(`gen_o_${o}_g`, ob.shared.type);
    mod.variable(`gen_o_${o}_e`, V.mapType(entryOf(ob).type));
  }
  mod.line(`val vars = (${mod.vars.join(", ")})`);
  mod.line();
  const init = {};
  for (const [k, c] of contracts) {
    init[`gen_p_${k}_g`] = c.shared.init;
    init[`gen_p_${k}_e`] = V.init(entryOf(c).init);
  }
  for (const link of Object.keys(m.links ?? {})) init[`gen_l_${link}`] = "List()";
  for (const [link, a] of assumed) {
    init[`gen_m_${link}_g`] = a.shared.init;
    init[`gen_m_${link}_e`] = V.init(entryOf(a).init);
    init[`gen_broke_${link}`] = "false";
  }
  for (const [o, ob] of observers) {
    init[`gen_o_${o}_g`] = ob.shared.init;
    init[`gen_o_${o}_e`] = V.init(entryOf(ob).init);
  }
  mod.line(`action init = ${mod.assign(init)}`);

  /** Updates of the observers tapping `link` at `event`, for a message about `x` (or global if null). */
  const taps = (link, event, x, msg) => {
    const set = {};
    for (const [o, ob] of observers) {
      const t = ob.taps?.[link]?.[event];
      if (t === undefined) continue;
      if (x === null) {
        if (t.global !== undefined)
          set[`gen_o_${o}_g`] = sub(t.global, { g: `gen_o_${o}_g`, m: msg });
      } else if (t.about !== undefined) {
        set[`gen_o_${o}_e`] = V.set(
          `gen_o_${o}_e`,
          x,
          sub(t.about, { e: V.get(`gen_o_${o}_e`, x), m: msg }),
        );
      }
    }
    return set;
  };
  /** Updates of assumption monitors on links into contract `kName` that observe its port `port`. */
  const observes = (kName, port, x, msg) => {
    const set = {};
    for (const [into, a] of assumed) {
      const t = a.observes?.[port];
      if (t === undefined || m.links[into].to.split(".")[0] !== kName) continue;
      if (x === null) {
        if (t.global !== undefined)
          set[`gen_m_${into}_g`] = sub(t.global, { g: `gen_m_${into}_g`, m: msg });
      } else if (t.about !== undefined) {
        set[`gen_m_${into}_e`] = V.set(
          `gen_m_${into}_e`,
          x,
          sub(t.about, { e: V.get(`gen_m_${into}_e`, x), m: msg }),
        );
      }
    }
    return set;
  };

  const actions = [];
  const fair = ["true"];
  const x = abstract ? "0" : "x";
  const ent = (name, at) => V.get(name, at);
  for (const [kName, k] of contracts) {
    const g = `gen_p_${kName}_g`;
    const e = `gen_p_${kName}_e`;
    // Reading.
    for (const [port, p] of entries(k.in)) {
      const link = linkOf(kName, "in", port);
      const l = `gen_l_${link}`;
      const a = assumed.get(link);
      // About a lease.
      const about = {
        [l]: `${l}.tail()`,
        ...(p.about === undefined
          ? {}
          : { [e]: V.set(e, "f.to", sub(p.about, { e: ent(e, "f.to"), m: "f.m" })) }),
        ...taps(link, "read", "f.to", "f.m"),
      };
      if (a !== undefined) {
        about[`gen_m_${link}_e`] = V.set(
          `gen_m_${link}_e`,
          "f.to",
          a.sent === undefined
            ? ent(`gen_m_${link}_e`, "f.to")
            : sub(a.sent, { e: ent(`gen_m_${link}_e`, "f.to"), m: "f.m" }),
        );
        about[`gen_broke_${link}`] =
          `(gen_broke_${link} or not(${a.may === undefined ? "false" : sub(a.may, { g: `gen_m_${link}_g`, e: ent(`gen_m_${link}_e`, "f.to"), m: "f.m" })}))`;
      }
      const global = {
        [l]: `${l}.tail()`,
        ...(p.global === undefined ? {} : { [g]: sub(p.global, { g, m: "f.m" }) }),
        ...taps(link, "read", null, "f.m"),
      };
      if (a !== undefined) {
        global[`gen_m_${link}_g`] =
          a.sentGlobal === undefined
            ? `gen_m_${link}_g`
            : sub(a.sentGlobal, { g: `gen_m_${link}_g`, m: "f.m" });
        global[`gen_broke_${link}`] =
          `(gen_broke_${link} or not(${a.mayGlobal === undefined ? "false" : sub(a.mayGlobal, { g: `gen_m_${link}_g`, m: "f.m" })}))`;
      }
      const fix = (s) => (abstract ? s.replaceAll("(f.to)", "") : s);
      void fix;
      mod.line(`action ${kName}_${port}_read = all {`);
      mod.line(`  ${l}.length() > 0,`);
      mod.line(`  val f = ${l}.head()`);
      mod.line(`  if (f.to == -1) ${mod.assign(global)} else ${mod.assign(about)},`);
      mod.line(`}`);
      actions.push(`${kName}_${port}_read`);
      fair.push(`weakFair(${kName}_${port}_read, vars)`);
    }
    // Sending.
    for (const [port, p] of entries(k.out)) {
      const link = linkOf(kName, "out", port);
      const l = `gen_l_${link}`;
      if (p.may !== undefined) {
        const set = {
          [e]: V.set(e, x, sub(p.sent, { e: ent(e, x), m: "m" })),
          [l]: `${l}.append({ to: ${x}, m: m })`,
          ...taps(link, "send", x, "m"),
          ...observes(kName, port, x, "m"),
        };
        const params = abstract ? "m" : "x, m";
        mod.line(`action ${kName}_${port}_send_of(${params}) = all {`);
        mod.line(`  ${sub(p.may, { g, e: ent(e, x), m: "m" })},`);
        mod.line(`  ${mod.assign(set)},`);
        mod.line(`}`);
        mod.line(
          abstract
            ? `action ${kName}_${port}_send = { nondet m = ${p.universe}.oneOf() ${kName}_${port}_send_of(m) }`
            : `action ${kName}_${port}_send = { nondet x = LEASES.oneOf() nondet m = ${p.universe}.oneOf() ${kName}_${port}_send_of(x, m) }`,
        );
        actions.push(`${kName}_${port}_send`);
      }
      if (p.mayGlobal !== undefined) {
        const set = {
          [g]: sub(p.sentGlobal, { g, m: "m" }),
          [l]: `${l}.append({ to: -1, m: m })`,
          ...taps(link, "send", null, "m"),
          ...observes(kName, port, null, "m"),
        };
        mod.line(`action ${kName}_${port}_sendG_of(m) = all {`);
        mod.line(`  ${sub(p.mayGlobal, { g, m: "m" })},`);
        mod.line(`  ${mod.assign(set)},`);
        mod.line(`}`);
        mod.line(
          `action ${kName}_${port}_sendG = { nondet m = ${p.globalUniverse}.oneOf() ${kName}_${port}_sendG_of(m) }`,
        );
        actions.push(`${kName}_${port}_sendG`);
      }
    }
    // Fair steps.
    const pr = k.progress;
    if (pr?.steps !== undefined) {
      const params = abstract ? "k" : "x, k";
      const sends = Object.entries(pr.answers ?? {}).map(
        ([port, t]) =>
          `{ nondet m = ${sub(t, { g, e: ent(e, x), k: "k" })}.oneOf() ${kName}_${port}_send_of(${abstract ? "m" : "x, m"}) }`,
      );
      mod.line(
        `action ${kName}_step_of(${params}) = all { ${sub(pr.pending, { g, e: ent(e, x), k: "k" })}, any { ${sends.join(", ")} } }`,
      );
      fair.push(
        abstract
          ? `${pr.steps}.forall(k => weakFair(${kName}_step_of(k), vars))`
          : `LEASES.forall(x => ${pr.steps}.forall(k => weakFair(${kName}_step_of(x, k), vars)))`,
      );
    }
    if (pr?.globalSteps !== undefined) {
      const sends = Object.entries(pr.globalAnswers ?? {}).map(
        ([port, t]) =>
          `{ nondet m = ${sub(t, { g, k: "k" })}.oneOf() ${kName}_${port}_sendG_of(m) }`,
      );
      mod.line(
        `action ${kName}_gstep_of(k) = all { ${sub(pr.globalPending, { g, k: "k" })}, any { ${sends.join(", ")} } }`,
      );
      fair.push(`${pr.globalSteps}.forall(k => weakFair(${kName}_gstep_of(k), vars))`);
    }
  }
  const finals = contracts.map(([kName, k]) => sub(k.final, { g: `gen_p_${kName}_g` }));
  mod.line(`/** Every part may stop here: nothing more happens. */`);
  mod.line(`action finished = all { ${finals.join(", ")}, ${mod.assign({})} }`);
  actions.push("finished");
  mod.line(`action step = any { ${actions.join(", ")} }`);
  mod.line();

  mod.line(
    `val A = and { true, ${[...assumed.keys()].map((link) => `not(gen_broke_${link})`).join(", ")} }`,
  );
  const invariants = observers.flatMap(([o, ob]) =>
    entries(ob.invariants).map(([, t]) =>
      V.forall((y) => sub(t, { g: `gen_o_${o}_g`, e: V.get(`gen_o_${o}_e`, y) })),
    ),
  );
  const formed = contracts.flatMap(([kName, k]) => [
    V.forall((y) => wellFormedAbout(k, `gen_p_${kName}_g`, V.get(`gen_p_${kName}_e`, y))),
    wellFormedGlobal(k, `gen_p_${kName}_g`),
  ]);
  mod.line(`val S = and { true, ${[...invariants, ...formed].join(", ")} }`);
  mod.line(`temporal fairness = and { ${fair.join(", ")} }`);
  const progress = observers
    .filter(([, ob]) => ob.progress !== undefined)
    .flatMap(([o, ob]) => {
      const out = [];
      if (ob.progress.steps !== undefined) {
        out.push(
          V.forall((y) => {
            const pending = sub(ob.progress.pending, {
              g: `gen_o_${o}_g`,
              e: V.get(`gen_o_${o}_e`, y),
              k: "k",
            });
            return `${ob.progress.steps}.forall(k => (${pending}).leadsTo(not(${pending})))`;
          }),
        );
      }
      if (ob.progress.globalSteps !== undefined) {
        const pending = sub(ob.progress.globalPending, { g: `gen_o_${o}_g`, k: "k" });
        out.push(`${ob.progress.globalSteps}.forall(k => (${pending}).leadsTo(not(${pending})))`);
      }
      return out;
    });
  mod.line(`temporal progress = fairness implies and { true, ${progress.join(", ")} }`);
  mod.line(`temporal noDeadEnd = always(enabled(step))`);
  mod.line(`temporal fairnessSatisfiable = not(fairness)`);
  const witnesses = observers.flatMap(([o, ob]) =>
    entries(ob.witnesses).map(([w, t]) => [
      `${o}:${w}`,
      `W_${o}_${w}`,
      V.forall((y) => sub(t, { g: `gen_o_${o}_g`, e: V.get(`gen_o_${o}_e`, y) })),
    ]),
  );
  for (const [, def, text] of witnesses) mod.line(`val ${def} = ${text}`);

  const checks = [
    { name: "A", invariant: "A" },
    { name: "S", invariant: "S" },
    { name: "S:progress", temporal: "progress" },
    { name: "V:S:noDeadEnd", temporal: "noDeadEnd" },
    { name: "V:S:fairness", temporal: "fairnessSatisfiable", expect: "violation" },
    ...witnesses.map(([w, def]) => ({ name: `W:S:${w}`, invariant: def, expect: "violation" })),
  ];
  return { name, text: mod.text(), checks, abstract };
}
