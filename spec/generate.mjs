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
  part.entry ?? { type: "bool", init: "false", representatives: "Set(false)" };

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
    // Only messages of its kind: a message about a lease is in the universe of those.
    const may = `${p.universe}.contains(m) and ${sub(p.may, { g: "g", e: "acc.e", m: "m" })}`;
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
    const may = `${p.globalUniverse}.contains(m) and ${sub(p.mayGlobal, { g: "acc.g", m: "m" })}`;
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

/**
 * An arbitrary value of the type named `name` (`bool`, or defined in
 * `types`, Quint's IR by name), for Apalache: an expression over the nondets
 * it adds through `nd`. Refuses a type with no finite enumeration (integers,
 * strings, lists, sets, maps), which an entry or a shared state mustn't have.
 */
function arbitrary(types, name, nd, where) {
  const unit = (t) => t.kind === "tup" && t.fields.fields.length === 0;
  const go = (t, seen) => {
    switch (t.kind) {
      case "bool":
        return nd("Set(false, true)");
      case "const": {
        const d = types.get(t.name);
        if (d === undefined) throw new Error(`${where}: no type ${t.name}`);
        if (d === null) throw new Error(`${where}: two modules define ${t.name} differently`);
        if (seen.includes(t.name)) throw new Error(`${where}: ${t.name} is recursive`);
        return go(d, [...seen, t.name]);
      }
      case "rec":
      case "tup": {
        if (t.fields.other.kind !== "empty") throw new Error(`${where}: an open ${t.kind}`);
        const fs = t.fields.fields.map((f) => [f.fieldName, go(f.fieldType, seen)]);
        return t.kind === "rec"
          ? `{ ${fs.map(([n, v]) => `${n}: ${v}`).join(", ")} }`
          : `(${fs.map(([, v]) => v).join(", ")})`;
      }
      case "sum":
        return nd(
          `Set(${t.fields.fields.map((f) => (unit(f.fieldType) ? f.fieldName : `${f.fieldName}(${go(f.fieldType, seen)})`)).join(", ")})`,
        );
      default:
        throw new Error(`${where}: ${name} holds a ${t.kind}, which has no finite enumeration`);
    }
  };
  if (name === "bool") return go({ kind: "bool" }, []);
  if (!/^\w+$/.test(name)) throw new Error(`${where}: ${name} isn't a type's name`);
  return go({ kind: "const", name }, []);
}

/**
 * The concrete instance of two leases, for Sim alone (see _Checking the
 * abstraction itself_ in the document): no steps, but a state predicate per
 * step, `Sim_<step>`, that each of its picks, where its guard holds, maps for
 * each lease onto an abstract step, with the witness the proof gives; and
 * `Sim_init`, that the initial state projects onto the abstract one. Apalache
 * checks them in every state of the types (`gen_arbitrary`, built by
 * `values` over `nondets`) and in the initial state: one goal per module.
 */
function simulationModule(o) {
  const mod = new Module(o.name, o.imports);
  mod.lines.push(`  import ${o.stepsModule}.* from "./${o.stepsModule}"`);
  mod.line(`pure val LEASES = Set(0, 1)`);
  for (const [f, type] of o.variables) mod.variable(f, type);
  mod.variable("gen_sim", "bool");
  mod.line(`type GenConc = ${o.concType}`);
  mod.line(`/** The abstract state of representative lease \`i\`. */`);
  mod.line(`pure def gen_proj(s: GenConc, i: int): GenAbs = { ${o.proj.join(", ")} }`);
  const init = { ...o.init };
  init.gen_sim = `not(LEASES.forall(i => gen_same(gen_proj(${o.record(o.init)}, i), ${o.absInit})))`;
  mod.line(`action init = ${mod.assign(init)}`);
  mod.line(`/** Any state of the types. */`);
  mod.line(`action gen_arbitrary = {`);
  for (const n of o.nondets) mod.line(`  ${n}`);
  mod.line(`  ${mod.assign({ ...Object.fromEntries(o.values), gen_sim: "false" })}`);
  mod.line(`}`);
  mod.line(`action gen_sim_start = any { init, gen_arbitrary }`);
  mod.line(`/** Nothing happens: the predicates are checked in the start states. */`);
  mod.line(`action step = ${mod.assign({})}`);
  mod.line(`val gen_state = ${o.record({})}`);
  const invariants = ["Sim_init"];
  mod.line(`val Sim_init = not(gen_sim)`);
  for (const st of o.steps) {
    const body = [
      bindPicks(st.picks),
      `val gen_ok = ${st.guard}`,
      ...st.binds,
      `val gen_pre = gen_state`,
      `val gen_post = ${o.record(st.set)}`,
      `gen_v(not(gen_ok) or LEASES.forall(i => ${st.sim("i")}))`,
    ];
    mod.line(
      `val Sim_${st.name} = ${enumerate(st.picks, st.cond ?? "true")}.forall(p => {\n    ${body.join("\n    ")}\n  })`,
    );
    invariants.push(`Sim_${st.name}`);
  }
  const checks = [{ name: o.check, invariants, init: "gen_sim_start", symbolic: true }];
  return { name: o.name, text: mod.text(), checks, symbolic: true };
}

// ---------------------------------------------------------------------------
// R: a component and one of its contracts, with its assumptions
//
// Three modules: the steps of the abstract instance as pure functions of its
// state and of what each step picks (`R_<c>_<a>_steps`); the abstract
// instance, which explores them (`_abstract`); and the concrete instance,
// which also checks that each of its steps maps, for every representative
// lease, onto one of them (the simulation in the proof of _Reducing over
// leases_), with the witness the proof gives.

/** Picks: [name, set expression] in order, each set over the state and the earlier picks; `cond` over all. */
function enumerate(picks, cond) {
  const fields = picks.map(([n]) => `f_${n}: ${n}`).join(", ");
  let inner = `{ ${fields} }`;
  for (let i = picks.length - 1; i >= 0; i--) {
    const [n, set] = picks[i];
    const filtered =
      i === picks.length - 1 && cond !== "true" ? `${set}.filter(${n} => ${cond})` : set;
    inner =
      i === picks.length - 1
        ? `${filtered}.map(${n} => ${inner})`
        : `flatten(${set}.map(${n} => ${inner}))`;
  }
  return inner;
}
const member = (picks, cond) =>
  [...picks.map(([n, set]) => `${set}.contains(${n})`), cond].join(" and ");
// A pick's field is prefixed: Quint reads \`p.m\` as a call when a \`val m\` is being defined.
// Only the picks \`body\` uses: Quint can't type \`p\` from an unused field alone.
const bindPicks = (picks, body) =>
  picks
    .filter(([n]) => body === undefined || new RegExp(`\\b${n}\\b`).test(body))
    .map(([n]) => `val ${n} = p.f_${n}`)
    .join("\n    ");

export function componentModules(m, cName, aName, types) {
  const c = m.components[cName];
  const k = m.contracts[aName];
  const base = `R_${cName}_${aName}`;
  const assumptions = Object.entries(c.assumes).map(([port, a]) => [port, m.assumptions[a]]);
  const partImports = [
    ...(m.modules?.vocabulary ?? []),
    c.module,
    k.module,
    ...assumptions.map(([, a]) => a.module),
    ...(c.properties?.module === undefined ? [] : [c.properties.module]),
  ];
  const ce = entryOf(c);
  const ke = entryOf(k);
  const fx = effectsOf(c);
  const outPorts = Object.keys(c.out ?? {}).filter((q) => k.out?.[q] !== undefined);
  // A step about another lease keeps only its outcome: the shared state and
  // the global outputs. The abstract instance takes the outcomes of the
  // representative entries; `Cover` checks that lease i's are among them.
  const globFields = Object.keys(c.out ?? {});
  // The picks' types: Apalache needs each pick record's.
  const outType = (q) => `List[${c.out[q].type}]`;
  const outcomeType = `{ g: ${c.shared.type}, ${globFields.map((q) => `glob_${q}: ${outType(q)}`).join(", ")} }`;
  const aboutType = `{ g: ${c.shared.type}, e: ${ce.type}, ${globFields.flatMap((q) => [`out_${q}: ${outType(q)}`, `glob_${q}: ${outType(q)}`]).join(", ")} }`;
  const outcome = (r) =>
    `{ g: ${r}.g, ${globFields.map((q) => `glob_${q}: ${r}.glob_${q}`).join(", ")} }`;
  // The outcomes another lease's step may have: any a representative entry
  // gives, on any message a representative of the assumption allows, or on
  // any event. Which message or event it was doesn't matter to lease i.
  const otherAbout = (port) => {
    const a = m.assumptions[c.assumes[port]];
    const may = sub(a.may, { g: `gen_eg_${port}`, e: "gen_ee", m: "gen_mm" });
    const about = sub(c.in[port].about, { g: "gen_cg", e: "gen_c", m: "gen_mm" });
    return `flatten(${a.universe}.filter(gen_mm => ${entryOf(a).representatives}.exists(gen_ee => ${may})).map(gen_mm => ${ce.representatives}.map(gen_c => ${outcome(about)})))`;
  };
  const otherEvent = () =>
    `flatten(${c.events.all}.map(gen_vv => flatten(${ce.representatives}.map(gen_c => ${sub(c.events.step, { g: "gen_cg", e: "gen_c", v: "gen_vv" })}.map(gen_rr => ${outcome("gen_rr")})))))`;
  /** The effects the other leases may sum to: every sum of the representatives' effects. */
  const closureOf = (each) =>
    `range(0, ${fx.universe}.size()).foldl(Set(${fx.zero}), (gen_acc, _) => gen_acc.union(tuples(gen_acc, ${ce.representatives}.map(gen_e => ${each("gen_e")}.f)).map(((gen_a, gen_b)) => ${sub(fx.plus, { a: "gen_a", b: "gen_b" })})))`;
  const fields = [
    ["gen_cg", c.shared.type, () => c.shared.init],
    ["gen_ce", ce.type, (V) => V.init(ce.init), true],
    ["gen_ag", k.shared.type, () => k.shared.init],
    ["gen_ae", ke.type, (V) => V.init(ke.init), true],
    ...assumptions.flatMap(([port, a]) => [
      [`gen_eg_${port}`, a.shared.type, () => a.shared.init],
      [`gen_ee_${port}`, entryOf(a).type, (V) => V.init(entryOf(a).init), true],
    ]),
    ["gen_broke", "bool", () => "false"],
  ];

  /** The steps of a variant: each { name, picks, cond, guard, binds, set, keys, sim }. */
  function steps(V) {
    const abstract = V.abstract;
    const running = sub(c.running, { g: "gen_cg" });
    const out = [];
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
    const finish = (set, broke, all = false) => {
      const res = {};
      const perLease = {};
      for (const [key, value] of Object.entries(set)) {
        const at = key.indexOf(":");
        if (at < 0) res[key] = value;
        else (perLease[key.slice(0, at)] ??= []).push([key.slice(at + 1), value]);
      }
      for (const [v, updates] of Object.entries(perLease)) {
        const name = `gen_${v}`;
        const value = updates[updates.length - 1][1];
        if (abstract) res[name] = value;
        else if (all) res[name] = `LEASES.mapBy(x => ${value})`;
        else res[name] = V.set(name, updates[0][0], value);
      }
      res.gen_broke = `(gen_broke or not(${broke.length === 0 ? "true" : broke.join(" and ")}))`;
      return res;
    };
    const aboutSet = (x, start) => {
      const set = { ...start, gen_cg: "r.g" };
      const o = outputs([[x, (q) => `r.out_${q}`]], (q) => `r.glob_${q}`, set);
      const res = finish(o.set, o.ok);
      res.gen_ce = V.set("gen_ce", x, "r.e");
      return res;
    };
    const otherSet = () => {
      const set = { gen_cg: "o.g" };
      const o = outputs([], (q) => `o.glob_${q}`, set);
      return finish(o.set, o.ok);
    };
    const othersEffect = (each, i) =>
      `LEASES.exclude(Set(${i})).fold(${fx.zero}, (acc, y) => ${sub(fx.plus, { a: "acc", b: `${each("gen_ce.get(y)")}.f` })})`;
    const globalSet = (each, after, start) => {
      const broke = [];
      let binds;
      let leases;
      if (abstract) {
        binds = [
          `val ri = ${each("gen_ce")}`,
          `val aft = ${after(sub(fx.plus, { a: "ri.f", b: "fo" }))}`,
        ];
        leases = [["i", (q) => `ri.out_${q}`]];
      } else {
        binds = [
          `val rs = LEASES.mapBy(x => ${each("gen_ce.get(x)")})`,
          `val aft = ${after(`LEASES.fold(${fx.zero}, (acc, x) => ${sub(fx.plus, { a: "acc", b: "rs.get(x).f" })})`)}`,
        ];
        leases = [["x", (q) => `rs.get(x).out_${q}`]];
      }
      const set = {
        ...start,
        gen_cg: "aft.g",
        gen_ce: abstract ? "ri.e" : "LEASES.mapBy(x => rs.get(x).e)",
      };
      const o = outputs(leases, (q) => `aft.glob_${q}`, set);
      const res = finish(o.set, [], !abstract);
      const okAll = abstract
        ? o.ok
        : o.ok.map((t) => (t.includes("rs.get(x)") ? `LEASES.forall(x => ${t})` : t));
      res.gen_broke = `(gen_broke or not(${[...broke, ...okAll].join(" and ") || "true"}))`;
      return { binds, set: res };
    };
    const closure = closureOf;

    for (const [port, p] of entries(c.in)) {
      const a = m.assumptions[c.assumes[port]];
      const kin = k.in?.[port];
      if (p.about !== undefined && a.may !== undefined) {
        const x = abstract ? "i" : "x";
        const ee = V.get(`gen_ee_${port}`, x);
        const start = { [`ee_${port}:${x}`]: sub(a.sent, { e: ee, m: "m" }) };
        if (kin?.about !== undefined)
          start[`ae:${x}`] = sub(kin.about, { e: V.get("gen_ae", x), m: "m" });
        const set = aboutSet(x, start);
        // finish() wrote the assumption's and contract's entries; keep them.
        out.push({
          name: `c_${port}_about`,
          picks: [
            ...(abstract ? [] : [["x", "LEASES", "int"]]),
            [
              "m",
              `${a.universe}.filter(gen_m => ${sub(a.may, { g: `gen_eg_${port}`, e: ee, m: "gen_m" })})`,
              p.type,
            ],
          ],
          cond: "true",
          guard: running,
          binds: [`val r = ${sub(p.about, { g: "gen_cg", e: V.get("gen_ce", x), m: "m" })}`],
          set,
          sim: abstract
            ? undefined
            : (i) =>
                `if (${i} == x) ${simCheck(`c_${port}_about`, i, "{ f_m: m }")} else ${simCheck(`c_${port}_other`, i, `{ f_o: ${outcome("r")} }`)}`,
        });
        if (abstract) {
          out.push({
            name: `c_${port}_other`,
            picks: [["o", otherAbout(port), outcomeType, "covered"]],
            cond: "true",
            guard: running,
            binds: [],
            set: otherSet(),
          });
        }
      }
      if (p.each !== undefined && a.mayGlobal !== undefined) {
        const each = (e) => sub(p.each, { g: "gen_cg", e, m: "m" });
        const after = (f) => sub(p.after, { g: "gen_cg", m: "m", f });
        const start = {
          [`gen_eg_${port}`]: sub(a.sentGlobal, { g: `gen_eg_${port}`, m: "m" }),
          ...(kin?.global === undefined
            ? {}
            : { gen_ag: sub(kin.global, { g: "gen_ag", m: "m" }) }),
        };
        const gs = globalSet(each, after, start);
        const mset = `${a.globalUniverse}.filter(gen_m => ${sub(a.mayGlobal, { g: `gen_eg_${port}`, m: "gen_m" })})`;
        out.push({
          name: `c_${port}_global`,
          picks: abstract
            ? [
                ["m", mset, p.type],
                ["fo", closure(each), fx.type, "covered"],
              ]
            : [["m", mset, p.type]],
          cond: "true",
          guard: running,
          binds: gs.binds,
          set: gs.set,
          sim: abstract
            ? undefined
            : (i) => simCheck(`c_${port}_global`, i, `{ f_m: m, f_fo: ${othersEffect(each, i)} }`),
        });
      }
    }
    if (c.events !== undefined) {
      const x = abstract ? "i" : "x";
      const fairSet = `${c.events.all}.filter(gen_v => ${sub(c.events.fair, { v: "gen_v" })})`;
      out.push({
        name: "c_event",
        picks: [
          ...(abstract ? [] : [["x", "LEASES", "int"]]),
          ["v", c.events.all, c.events.type],
          ["r", sub(c.events.step, { g: "gen_cg", e: V.get("gen_ce", x), v: "v" }), aboutType],
        ],
        cond: "true",
        guard: running,
        binds: [],
        set: aboutSet(x, {}),
        keys: abstract
          ? [["v", fairSet]]
          : [
              ["x", "LEASES"],
              ["v", fairSet],
            ],
        sim: abstract
          ? undefined
          : (i) =>
              `if (${i} == x) ${simCheck("c_event", i, "{ f_v: v, f_r: r }")} else ${simCheck("c_event_other", i, `{ f_o: ${outcome("r")} }`)}`,
      });
      if (abstract) {
        out.push({
          name: "c_event_other",
          picks: [["o", otherEvent(), outcomeType, "covered"]],
          cond: "true",
          guard: running,
          binds: [],
          set: otherSet(),
        });
      }
    }
    if (c.globalEvents !== undefined) {
      const ge = c.globalEvents;
      const each = (e) => sub(ge.each, { g: "gen_cg", e, v: "v" });
      const after = (f) => sub(ge.after, { g: "gen_cg", v: "v", f });
      const gs = globalSet(each, after, {});
      const vset = `${ge.all}.filter(gen_v => ${sub(ge.guard, { g: "gen_cg", v: "gen_v" })})`;
      out.push({
        name: "c_global_event",
        picks: abstract
          ? [
              ["v", vset, ge.type],
              ["fo", closure(each), fx.type, "covered"],
            ]
          : [["v", vset, ge.type]],
        cond: "true",
        guard: running,
        binds: gs.binds,
        set: gs.set,
        keys: [["v", `${ge.all}.filter(gen_v => ${sub(ge.fair, { v: "gen_v" })})`]],
        sim: abstract
          ? undefined
          : (i) => simCheck("c_global_event", i, `{ f_v: v, f_fo: ${othersEffect(each, i)} }`),
      });
    }
    const finals = [
      sub(c.final, { g: "gen_cg" }),
      ...assumptions.map(([port, a]) => sub(a.final, { g: `gen_eg_${port}` })),
    ].join(" and ");
    out.push({
      name: "finished",
      picks: [["gen_u", "Set(0)", "int"]],
      cond: "true",
      guard: finals,
      binds: [],
      set: {},
      sim: abstract ? undefined : (i) => simCheck("finished", i, "{ f_gen_u: 0 }"),
    });
    return out;
  }

  /** Concrete: the step maps, for representative `i`, onto abstract step `name` with picks `w`. */
  function simCheck(name, i, w) {
    return `{ val pre = gen_proj(gen_pre, ${i}) val w = ${w} sim_in_${name}(pre, w) and ok_${name}(pre, w) and gen_same(next_${name}(pre, w), gen_proj(gen_post, ${i})) }`;
  }

  // In the steps module, the state is bound to locals renamed `l<field>`:
  // Quint's TLA+ output can't have a local named like a variable of a
  // module importing it.
  const stateBinds = (s) => fields.map(([f]) => `val l${f} = ${s}.${f}`).join("\n    ");
  const fieldNames = new RegExp(`(?<![.\\w])(${fields.map(([f]) => f).join("|")})(?![\\w:])`, "g");
  const local = (text) => text.replace(fieldNames, "l$1");
  const absType = `{ ${fields.map(([f, t]) => `${f}: ${t}`).join(", ")} }`;
  const concType = `{ ${fields.map(([f, t, , indexed]) => `${f}: ${indexed ? `int -> ${t}` : t}`).join(", ")} }`;
  const record = (set) => `{ ${fields.map(([f]) => `${f}: ${set[f] ?? f}`).join(", ")} }`;

  // The steps module: the abstract instance's steps, and the monitors' helpers.
  const absV = variant(true);
  const absSteps = steps(absV);
  const sm = new Module(`${base}_steps`, partImports);
  sm.line(`type GenAbs = ${absType}`);
  sm.line(
    `/** Starts a body with a name: one starting with a parenthesis would continue the binding before it as a call. */`,
  );
  sm.line(`pure def gen_v(x) = x`);
  for (const q of outPorts) monitorHelpers(sm, k, q);
  for (const [port, a] of assumptions) {
    const ae = entryOf(a);
    for (const [q, t] of entries(a.observes)) {
      const type = c.out[q].type;
      sm.line(`pure def e_${port}_${q}_seen(e: ${ae.type}, outs: List[${type}]): ${ae.type} =`);
      sm.line(
        `  outs.foldl(e, (x, m) => ${t.about === undefined ? "x" : sub(t.about, { e: "x", m: "m" })})`,
      );
      sm.line(
        `pure def e_${port}_${q}_seenG(g: ${a.shared.type}, outs: List[${type}]): ${a.shared.type} =`,
      );
      sm.line(
        `  outs.foldl(g, (x, m) => ${t.global === undefined ? "x" : sub(t.global, { g: "x", m: "m" })})`,
      );
    }
  }
  sm.line(`/** Two abstract states agree but on whether a check failed. */`);
  sm.line(
    `pure def gen_same(a: GenAbs, b: GenAbs): bool = ${fields
      .filter(([f]) => f !== "gen_broke")
      .map(([f]) => `a.${f} == b.${f}`)
      .join(" and ")}`,
  );
  for (const st of absSteps) {
    // Typed throughout: Apalache can't take Quint's open records.
    const pt = `GenPicks_${st.name}`;
    sm.line(`type ${pt} = { ${st.picks.map(([n, , t]) => `f_${n}: ${t}`).join(", ")} }`);
    sm.line(`pure def dom_${st.name}(s: GenAbs): Set[${pt}] = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  gen_v(${local(enumerate(st.picks, st.cond))})`);
    sm.line(`}`);
    sm.line(`pure def in_${st.name}(s: GenAbs, p: ${pt}): bool = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks)}`);
    sm.line(`  gen_v(${local(member(st.picks, st.cond))})`);
    sm.line(`}`);
    // For Sim: the picks' domains but those Cover vouches for (an
    // outcome or an effect of other leases), whose sets Cover is built from.
    const own = st.picks.filter(([, , , covered]) => covered === undefined);
    const ownMember = member(own, st.cond ?? "true");
    sm.line(`pure def sim_in_${st.name}(s: GenAbs, p: ${pt}): bool = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(own, ownMember)}`);
    sm.line(`  gen_v(${local(ownMember)})`);
    sm.line(`}`);
    sm.line(`pure def ok_${st.name}(s: GenAbs, p: ${pt}): bool = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, st.guard)}`);
    sm.line(`  gen_v(${local(st.guard)})`);
    sm.line(`}`);
    sm.line(`pure def next_${st.name}(s: GenAbs, p: ${pt}): GenAbs = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, [...st.binds, record(st.set)].join(" "))}`);
    for (const b of st.binds) sm.line(`  ${local(b)}`);
    sm.line(`  gen_v(${local(record(st.set))})`);
    sm.line(`}`);
  }

  /**
   * Cover over the state's variables: what each lease's steps do is among
   * what the representatives' do, so that the abstract steps about other
   * leases cover theirs (see the induction in _Reducing over leases_).
   */
  function coverOf(V) {
    const running = sub(c.running, { g: "gen_cg" });
    const cover = [];
    for (const [port, p] of entries(c.in)) {
      const a = m.assumptions[c.assumes[port]];
      if (p.about !== undefined && a.may !== undefined) {
        cover.push(
          V.forall((x) => {
            const mayI = sub(a.may, {
              g: `gen_eg_${port}`,
              e: V.get(`gen_ee_${port}`, x),
              m: "gen_m",
            });
            const mine = outcome(sub(p.about, { g: "gen_cg", e: V.get("gen_ce", x), m: "gen_m" }));
            return `${a.universe}.forall(gen_m => (${running} and ${mayI}) implies ${otherAbout(port)}.contains(${mine}))`;
          }),
        );
      }
      if (p.each !== undefined && a.mayGlobal !== undefined) {
        const each = (e) => sub(p.each, { g: "gen_cg", e, m: "gen_m" });
        cover.push(
          `${a.globalUniverse}.forall(gen_m => (${running} and ${sub(a.mayGlobal, { g: `gen_eg_${port}`, m: "gen_m" })}) implies ${V.forall((x) => `${closureOf(each)}.contains(${each(V.get("gen_ce", x))}.f)`)})`,
        );
      }
    }
    if (c.events !== undefined) {
      cover.push(
        V.forall((x) => {
          const step = sub(c.events.step, { g: "gen_cg", e: V.get("gen_ce", x), v: "gen_v" });
          return `${c.events.all}.forall(gen_v => ${running} implies ${step}.forall(gen_r => ${otherEvent()}.contains(${outcome("gen_r")})))`;
        }),
      );
    }
    if (c.globalEvents !== undefined) {
      const ge = c.globalEvents;
      const each = (e) => sub(ge.each, { g: "gen_cg", e, v: "gen_v" });
      cover.push(
        `${ge.all}.forall(gen_v => (${running} and ${sub(ge.guard, { g: "gen_cg", v: "gen_v" })}) implies ${V.forall((x) => `${closureOf(each)}.contains(${each(V.get("gen_ce", x))}.f)`)})`,
      );
    }
    return `and { true, ${cover.join(", ")} }`;
  }

  const id = `${cName}/${aName}`;

  // The abstract instance: TLC explores it, and checks the obligations on it.
  function abstractInstance(name) {
    const V = absV;
    const mod = new Module(name, partImports);
    mod.lines.push(`  import ${base}_steps.* from "./${base}_steps"`);
    for (const [f, t] of fields) mod.variable(f, t);
    mod.line(`val vars = (${mod.vars.join(", ")})`);
    mod.line(
      `action init = ${mod.assign(Object.fromEntries(fields.map(([f, , i]) => [f, i(V)])))}`,
    );
    mod.line(`val gen_state = ${record({})}`);
    const actions = [];
    const fair = ["true"];
    for (const st of absSteps) {
      const body = (filter) =>
        [
          `nondet p = dom_${st.name}(gen_state)${filter}.oneOf()`,
          `all { ok_${st.name}(gen_state, p), ${mod.assign(Object.fromEntries(fields.map(([f]) => [f, `next_${st.name}(gen_state, p).${f}`])))} }`,
        ].join("\n    ");
      mod.line(`action ${st.name} = {\n    ${body("")}\n  }`);
      actions.push(st.name);
      if (st.keys !== undefined) {
        const params = st.keys.map(([kk]) => `key_${kk}`).join(", ");
        const filter = `.filter(p => ${st.keys.map(([kk]) => `p.f_${kk} == key_${kk}`).join(" and ")})`;
        mod.line(`action ${st.name}_of(${params}) = {\n    ${body(filter)}\n  }`);
        let f = `weakFair(${st.name}_of(${st.keys.map(([kk]) => kk).join(", ")}), vars)`;
        for (const [kk, set] of [...st.keys].reverse()) f = `${set}.forall(${kk} => ${f})`;
        fair.push(f);
      }
    }
    mod.line(`action step = any { ${actions.join(", ")} }`);
    mod.line();
    const running = sub(c.running, { g: "gen_cg" });
    const accepts = [];
    for (const port of Object.keys(c.in ?? {})) {
      const a = m.assumptions[c.assumes[port]];
      const may = [];
      if (a.may !== undefined) {
        may.push(
          `${entryOf(a).representatives}.exists(ee => ${a.universe}.exists(m => ${sub(a.may, { g: `gen_eg_${port}`, e: "ee", m: "m" })}))`,
        );
      }
      if (a.mayGlobal !== undefined) {
        may.push(
          `${a.globalUniverse}.exists(m => ${sub(a.mayGlobal, { g: `gen_eg_${port}`, m: "m" })})`,
        );
      }
      if (may.length > 0) accepts.push(`((${may.join(" or ")}) implies ${running})`);
    }
    const r = [
      "not(gen_broke)",
      ...accepts,
      wellFormedAbout(k, "gen_ag", "gen_ae"),
      wellFormedGlobal(k, "gen_ag"),
      monoidLaws(fx),
      ...universeChecks(m, c, k, assumptions),
    ];
    mod.line(`val R = and { ${r.join(", ")} }`);
    mod.line(`val Cover = ${coverOf(V)}`);
    const local = entries(c.properties?.invariants).map(([, t]) =>
      sub(t, { g: "gen_cg", e: "gen_ce" }),
    );
    mod.line(`val L = and { true, ${local.join(", ")} }`);
    mod.line(`temporal fairness = and { ${fair.join(", ")} }`);
    const progress = [];
    if (k.progress?.steps !== undefined) {
      const pending = sub(k.progress.pending, { g: "gen_ag", e: "gen_ae", k: "k" });
      progress.push(`${k.progress.steps}.forall(k => (${pending}).leadsTo(not(${pending})))`);
    }
    if (k.progress?.globalSteps !== undefined) {
      const pending = sub(k.progress.globalPending, { g: "gen_ag", k: "k" });
      progress.push(`${k.progress.globalSteps}.forall(k => (${pending}).leadsTo(not(${pending})))`);
    }
    if (progress.length > 0)
      mod.line(`temporal P = fairness implies and { ${progress.join(", ")} }`);
    mod.line(`temporal noDeadEnd = always(enabled(step))`);
    mod.line(`temporal fairnessSatisfiable = not(fairness)`);
    const witnesses = entries(c.properties?.witnesses);
    for (const [w, t] of witnesses) {
      mod.line(`val W_${w} = ${sub(t, { g: "gen_cg", e: "gen_ce", c: "gen_ag", d: "gen_ae" })}`);
    }
    const checks = [
      { name: `R:${id}`, invariant: "R" },
      { name: `Cover:${id}`, invariant: "Cover" },
      { name: `L:${cName}`, invariant: "L" },
      ...(progress.length === 0 ? [] : [{ name: `P:${id}`, temporal: "P" }]),
      { name: `V:${id}:noDeadEnd`, temporal: "noDeadEnd" },
      { name: `V:${id}:fairness`, temporal: "fairnessSatisfiable", expect: "violation" },
      ...witnesses.map(([w]) => ({
        name: `W:${id}:${w}`,
        invariant: `W_${w}`,
        expect: "violation",
      })),
    ];
    return { name, text: mod.text(), checks, abstract: true };
  }

  // The concrete instance, for Sim. That an outcome or an effect of the
  // other leases is in its pick's domain is Cover's (on the abstract
  // instance, from the same sets), and left out here (`sim_in_`). Two
  // leases suffice: a step is about one lease or global, and a global
  // step's effect of the other leases is any sum of their effects, each in
  // the closure by Cover, and the closure holds every sum.
  function symbolicInstance(name) {
    const V = variant(false);
    const nondets = [];
    const nd = (set) => {
      const n = `gen_n${String(nondets.length)}`;
      nondets.push(`nondet ${n} = ${set}.oneOf()`);
      return n;
    };
    return simulationModule({
      name,
      check: `Sim:${id}`,
      imports: partImports,
      stepsModule: `${base}_steps`,
      variables: fields.map(([f, t, , indexed]) => [f, indexed ? V.mapType(t) : t]),
      concType,
      proj: fields.map(([f, , , indexed]) => `${f}: ${indexed ? `s.${f}.get(i)` : `s.${f}`}`),
      init: Object.fromEntries(fields.map(([f, , i]) => [f, i(V)])),
      absInit: `{ ${fields.map(([f, , i]) => `${f}: ${i(absV)}`).join(", ")} }`,
      nondets,
      values: fields.map(([f, t, , indexed]) => {
        const one = () => arbitrary(types, t, nd, `${base}.${f}`);
        return [f, indexed ? `Map(0 -> ${one()}, 1 -> ${one()})` : one()];
      }),
      record,
      steps: steps(V),
    });
  }

  return [
    { name: sm.name, text: sm.text(), checks: [], helper: true },
    symbolicInstance(base),
    abstractInstance(`${base}_abstract`),
  ];
}

/** Each port's messages about a lease and its global ones are told apart: their universes are disjoint. */
function universeChecks(m, c, k, assumptions) {
  const checks = [];
  const disjoint = (a, b) =>
    a === undefined || b === undefined ? "true" : `${a}.intersect(${b}) == Set()`;
  for (const p of Object.values(k.out ?? {})) checks.push(disjoint(p.universe, p.globalUniverse));
  for (const [, a] of assumptions) checks.push(disjoint(a.universe, a.globalUniverse));
  return checks;
}

// ---------------------------------------------------------------------------
// A and S: compositions of contracts, one per set of contracts some check
// needs (see "Compositions per check" in docs/formal-verification.md)
//
// An assumption is checked with the contract sending into its link, and the
// contract it observes, if it observes one; an observer, with the contracts
// sending into the links it taps, and those reading the links it taps on
// reading. A link between two contracts of a composition is a FIFO
// queue; one from a contract left out is a free source, delivering any
// message of its sender's universes at any time, straight to the reader;
// one to a contract left out takes what is sent, through its monitors and
// taps. Sound by weakening: the contracts left out behave as some free
// source does, and a monitor judges at sending what it would at reading, the
// link being FIFO and its reader observing nothing of the sender.
//
// Per composition, three modules, as for R: the abstract steps as pure
// functions, the abstract instance (TLC checks every obligation on it), and
// the concrete instance of two leases, for Sim alone: Apalache checks that
// each step maps onto an abstract step for each representative lease, by one
// step from every state of the types (and from the initial state): a step
// about lease `i`, or global, onto the abstract step with the same message;
// a step about another lease onto a stutter.

/** The compositions the checks need: each with its contracts, the assumptions (by link) and observers checked. */
export function compositions(m) {
  const found = new Map();
  const add = (parts, update) => {
    const contracts = [...new Set(parts)].sort();
    const key = contracts.join("+");
    if (!found.has(key)) found.set(key, { key, contracts, assumptions: new Map(), observers: [] });
    update(found.get(key));
  };
  for (const c of Object.values(m.components ?? {})) {
    for (const contract of c.contracts) {
      for (const [port, name] of entries(c.assumes)) {
        const link = entries(m.links).find(([, l]) => l.to === `${contract}.${port}`)?.[0];
        if (link === undefined) continue;
        const a = m.assumptions[name];
        const sender = m.links[link].from.split(".")[0];
        const observed = Object.keys(a.observes ?? {}).length > 0 ? [contract] : [];
        add([sender, ...observed], (comp) => comp.assumptions.set(link, a));
      }
    }
  }
  for (const [o, ob] of entries(m.observers)) {
    const parts = [];
    for (const [link, t] of entries(ob.taps)) {
      parts.push(m.links[link].from.split(".")[0]);
      if (t.read !== undefined) parts.push(m.links[link].to.split(".")[0]);
    }
    add(parts, (comp) => comp.observers.push([o, ob]));
  }
  return [...found.values()];
}

/** Lists of up to two frames, for Apalache: a step reads a list's head, or appends to it, and the projection filters it, so two frames give every case of a frame kept or dropped, first or not. */
function arbitraryFrames(types, type, nd, where) {
  const frame = () =>
    `{ to: ${nd("Set(-1, 0, 1)")}, m: ${arbitrary(types, type, nd, `${where}.m`)} }`;
  const a = frame();
  const b = frame();
  return nd(`Set(List(), List(${a}), List(${a}, ${b}))`);
}

export function systemModules(m, prefix, types) {
  return compositions(m).flatMap((comp) => compositionModules(m, prefix, comp, types));
}

function compositionModules(m, prefix, comp, types) {
  const base = `S_${prefix}_${comp.contracts.join("_")}`;
  const key = comp.key;
  const contracts = comp.contracts.map((n) => [n, m.contracts[n]]);
  const included = new Set(comp.contracts);
  const observers = comp.observers;
  const assumed = comp.assumptions;
  const ends = (link) => {
    const [from, fromPort] = m.links[link].from.split(".");
    const [to, toPort] = m.links[link].to.split(".");
    return { from, fromPort, to, toPort };
  };
  // A free source takes its universes from its sender's module, and sends
  // what its reader's assumption allows, if it has one: the assumption is
  // what A checks of the real sender, in a composition of its own.
  const sources = Object.keys(m.links ?? {}).filter(
    (l) => !included.has(ends(l).from) && included.has(ends(l).to),
  );
  const given = new Map();
  for (const link of sources) {
    const { to, toPort } = ends(link);
    const reader = Object.values(m.components ?? {}).find((c) => c.contracts.includes(to));
    const name = reader?.assumes?.[toPort];
    if (name !== undefined) given.set(link, m.assumptions[name]);
  }
  /** The assumptions monitored: those checked, and those a free source keeps. */
  const monitored = new Map([...assumed, ...given]);
  const partImports = [
    ...new Set([
      ...(m.modules?.vocabulary ?? []),
      ...contracts.map(([, k]) => k.module),
      ...sources.map((l) => m.contracts[ends(l).from].module),
      ...[...monitored.values()].map((a) => a.module),
      ...observers.map(([, o]) => o.module),
    ]),
  ];
  /** A link of the composition: a queue between two of its contracts, a free source into one, or a sink out of one. */
  const kindOf = (link) => {
    const { from, to } = ends(link);
    if (included.has(from) && included.has(to)) return "queue";
    if (included.has(to)) return "source";
    if (included.has(from)) return "sink";
    return "none";
  };
  const linkOf = (part, dir, port) =>
    entries(m.links).find(([, l]) => l[dir === "out" ? "from" : "to"] === `${part}.${port}`)[0];
  const senderPort = (link) => {
    const { from, fromPort } = ends(link);
    return m.contracts[from].out[fromPort];
  };
  const queues = Object.keys(m.links ?? {}).filter((l) => kindOf(l) === "queue");
  // [name, type, init(V), kind]: kind "entry" (indexed), "link", "broke", or shared.
  const fields = [];
  for (const [k, c] of contracts) {
    fields.push([`gen_p_${k}_g`, c.shared.type, () => c.shared.init]);
    fields.push([`gen_p_${k}_e`, entryOf(c).type, (V) => V.init(entryOf(c).init), "entry"]);
  }
  for (const link of queues) {
    fields.push([`gen_l_${link}`, senderPort(link).type, () => "List()", "link"]);
  }
  for (const [link, a] of monitored) {
    fields.push([`gen_m_${link}_g`, a.shared.type, () => a.shared.init]);
    fields.push([`gen_m_${link}_e`, entryOf(a).type, (V) => V.init(entryOf(a).init), "entry"]);
    if (assumed.has(link)) fields.push([`gen_broke_${link}`, "bool", () => "false", "broke"]);
  }
  for (const [o, ob] of observers) {
    fields.push([`gen_o_${o}_g`, ob.shared.type, () => ob.shared.init]);
    fields.push([`gen_o_${o}_e`, entryOf(ob).type, (V) => V.init(entryOf(ob).init), "entry"]);
  }
  const fieldType = ([, t, , kind], V) =>
    kind === "entry" ? V.mapType(t) : kind === "link" ? `List[{ to: int, m: ${t} }]` : t;

  /** The steps of a variant; in the concrete one, sends and fair steps name a lease `x`. */
  function steps(V) {
    const abstract = V.abstract;
    const x = abstract ? "0" : "x";
    const ent = (name, at) => V.get(name, at);
    const taps = (link, event, at, msg) => {
      const set = {};
      for (const [o, ob] of observers) {
        const t = ob.taps?.[link]?.[event];
        if (t === undefined) continue;
        if (at === null) {
          if (t.global !== undefined)
            set[`gen_o_${o}_g`] = sub(t.global, { g: `gen_o_${o}_g`, m: msg });
        } else if (t.about !== undefined) {
          set[`gen_o_${o}_e`] = V.set(
            `gen_o_${o}_e`,
            at,
            sub(t.about, { e: ent(`gen_o_${o}_e`, at), m: msg }),
          );
        }
      }
      return set;
    };
    const observes = (kName, port, at, msg) => {
      const set = {};
      for (const [into, a] of monitored) {
        const t = a.observes?.[port];
        if (t === undefined || ends(into).to !== kName) continue;
        if (at === null) {
          if (t.global !== undefined)
            set[`gen_m_${into}_g`] = sub(t.global, { g: `gen_m_${into}_g`, m: msg });
        } else if (t.about !== undefined) {
          set[`gen_m_${into}_e`] = V.set(
            `gen_m_${into}_e`,
            at,
            sub(t.about, { e: ent(`gen_m_${into}_e`, at), m: msg }),
          );
        }
      }
      return set;
    };
    /** The assumption on `link` judges a message about lease `at` (null: global). */
    // (A free source's assumption only follows: the source keeps to it.)
    const judge = (link, at, msg) => {
      const a = monitored.get(link);
      if (a === undefined) return {};
      const broke = (may) =>
        assumed.has(link)
          ? { [`gen_broke_${link}`]: `(gen_broke_${link} or not(${may ?? "false"}))` }
          : {};
      if (at === null) {
        return {
          ...(a.sentGlobal === undefined
            ? {}
            : { [`gen_m_${link}_g`]: sub(a.sentGlobal, { g: `gen_m_${link}_g`, m: msg }) }),
          ...broke(
            a.mayGlobal === undefined
              ? undefined
              : sub(a.mayGlobal, { g: `gen_m_${link}_g`, m: msg }),
          ),
        };
      }
      return {
        ...(a.sent === undefined
          ? {}
          : {
              [`gen_m_${link}_e`]: V.set(
                `gen_m_${link}_e`,
                at,
                sub(a.sent, { e: ent(`gen_m_${link}_e`, at), m: msg }),
              ),
            }),
        ...broke(
          a.may === undefined
            ? undefined
            : sub(a.may, { g: `gen_m_${link}_g`, e: ent(`gen_m_${link}_e`, at), m: msg }),
        ),
      };
    };
    /** Contract `kName` reads `msg` from port `port` (on `link`), about lease `at` or global (null). */
    const reads = (kName, k, port, link, at, msg) => {
      const p = k.in[port];
      const g = `gen_p_${kName}_g`;
      const e = `gen_p_${kName}_e`;
      if (at === null) {
        return {
          ...(p.global === undefined ? {} : { [g]: sub(p.global, { g, m: msg }) }),
          ...taps(link, "read", null, msg),
          ...judge(link, null, msg),
        };
      }
      return {
        ...(p.about === undefined
          ? {}
          : { [e]: V.set(e, at, sub(p.about, { e: ent(e, at), m: msg })) }),
        ...taps(link, "read", at, msg),
        ...judge(link, at, msg),
      };
    };
    const out = [];
    for (const [kName, k] of contracts) {
      const g = `gen_p_${kName}_g`;
      const e = `gen_p_${kName}_e`;
      for (const port of Object.keys(k.in ?? {})) {
        const link = linkOf(kName, "in", port);
        const msgType = senderPort(link).type;
        if (kindOf(link) === "queue") {
          const l = `gen_l_${link}`;
          const about = { [l]: `${l}.tail()`, ...reads(kName, k, port, link, "f.to", "f.m") };
          const global = { [l]: `${l}.tail()`, ...reads(kName, k, port, link, null, "f.m") };
          const set = {};
          for (const v of new Set([...Object.keys(about), ...Object.keys(global)])) {
            set[v] = `if (f.to == -1) ${global[v] ?? v} else ${about[v] ?? v}`;
          }
          out.push({
            name: `${kName}_${port}_read`,
            picks: [["gen_u", "Set(0)", "int"]],
            guard: `${l}.length() > 0`,
            binds: [`val f = ${l}.head()`],
            set,
            fair: true,
            sim: (i) =>
              `if (${l}.head().to == -1 or ${l}.head().to == ${i}) ${simCheck(`${kName}_${port}_read`, i, "{ f_gen_u: 0 }")} else ${stutter(i)}`,
          });
        } else {
          // A free source: any message of the sender's universes, at any
          // time, that the reader's assumption allows, if it has one.
          const sp = senderPort(link);
          const a = given.get(link);
          const mg = `gen_m_${link}_g`;
          if (sp.may !== undefined && (a === undefined || a.may !== undefined)) {
            out.push({
              name: `${kName}_${port}_free`,
              picks: [...(abstract ? [] : [["x", "LEASES", "int"]]), ["m", sp.universe, msgType]],
              guard:
                a === undefined
                  ? "true"
                  : sub(a.may, { g: mg, e: ent(`gen_m_${link}_e`, x), m: "m" }),
              binds: [],
              set: reads(kName, k, port, link, x, "m"),
              sim: (i) =>
                `if (x == ${i}) ${simCheck(`${kName}_${port}_free`, i, "{ f_m: m }")} else ${stutter(i)}`,
            });
          }
          if (sp.mayGlobal !== undefined && (a === undefined || a.mayGlobal !== undefined)) {
            out.push({
              name: `${kName}_${port}_freeG`,
              picks: [["m", sp.globalUniverse, msgType]],
              guard: a === undefined ? "true" : sub(a.mayGlobal, { g: mg, m: "m" }),
              binds: [],
              set: reads(kName, k, port, link, null, "m"),
              sim: (i) => simCheck(`${kName}_${port}_freeG`, i, "{ f_m: m }"),
            });
          }
        }
      }
      for (const [port, p] of entries(k.out)) {
        const link = linkOf(kName, "out", port);
        const l = `gen_l_${link}`;
        const queue = kindOf(link) === "queue";
        if (p.may !== undefined) {
          out.push({
            name: `${kName}_${port}_send`,
            picks: [...(abstract ? [] : [["x", "LEASES", "int"]]), ["m", p.universe, p.type]],
            guard: sub(p.may, { g, e: ent(e, x), m: "m" }),
            binds: [],
            set: {
              [e]: V.set(e, x, sub(p.sent, { e: ent(e, x), m: "m" })),
              ...(queue ? { [l]: `${l}.append({ to: ${x}, m: m })` } : judge(link, x, "m")),
              ...taps(link, "send", x, "m"),
              ...observes(kName, port, x, "m"),
            },
            sim: (i) =>
              `if (x == ${i}) ${simCheck(`${kName}_${port}_send`, i, "{ f_m: m }")} else ${stutter(i)}`,
          });
        }
        if (p.mayGlobal !== undefined) {
          out.push({
            name: `${kName}_${port}_sendG`,
            picks: [["m", p.globalUniverse, p.type]],
            guard: sub(p.mayGlobal, { g, m: "m" }),
            binds: [],
            set: {
              [g]: sub(p.sentGlobal, { g, m: "m" }),
              ...(queue ? { [l]: `${l}.append({ to: -1, m: m })` } : judge(link, null, "m")),
              ...taps(link, "send", null, "m"),
              ...observes(kName, port, null, "m"),
            },
            sim: (i) => simCheck(`${kName}_${port}_sendG`, i, "{ f_m: m }"),
          });
        }
      }
    }
    const finals = contracts
      .map(([kName, k]) => sub(k.final, { g: `gen_p_${kName}_g` }))
      .join(" and ");
    out.push({
      name: "finished",
      picks: [["gen_u", "Set(0)", "int"]],
      guard: finals,
      binds: [],
      set: {},
      sim: (i) => simCheck("finished", i, "{ f_gen_u: 0 }"),
    });
    return out;
  }

  function simCheck(name, i, w) {
    return `{ val pre = gen_proj(gen_pre, ${i}) val w = ${w} sim_in_${name}(pre, w) and ok_${name}(pre, w) and gen_same(next_${name}(pre, w), gen_proj(gen_post, ${i})) }`;
  }
  function stutter(i) {
    return `gen_same(gen_proj(gen_pre, ${i}), gen_proj(gen_post, ${i}))`;
  }

  const absV = variant(true);
  const absType = `{ ${fields.map((f) => `${f[0]}: ${fieldType(f, absV)}`).join(", ")} }`;
  const concType = `{ ${fields.map((f) => `${f[0]}: ${fieldType(f, variant(false))}`).join(", ")} }`;
  const record = (set) => `{ ${fields.map(([f]) => `${f}: ${set[f] ?? f}`).join(", ")} }`;
  const stateBinds = (s) => fields.map(([f]) => `val l${f} = ${s}.${f}`).join("\n    ");
  const fieldNames = new RegExp(`(?<![.\\w])(${fields.map(([f]) => f).join("|")})(?![\\w:])`, "g");
  const local = (text) => text.replace(fieldNames, "l$1");

  const absSteps = steps(absV);
  const sm = new Module(`${base}_steps`, partImports);
  sm.line(`type GenAbs = ${absType}`);
  sm.line(
    `/** Starts a body with a name: one starting with a parenthesis would continue the binding before it as a call. */`,
  );
  sm.line(`pure def gen_v(x) = x`);
  sm.line(`/** Two abstract states agree but on whether a check failed. */`);
  sm.line(
    `pure def gen_same(a: GenAbs, b: GenAbs): bool = ${
      fields
        .filter(([, , , kind]) => kind !== "broke")
        .map(([f]) => `a.${f} == b.${f}`)
        .join(" and ") || "true"
    }`,
  );
  for (const st of absSteps) {
    // Typed throughout: Apalache can't take Quint's open records.
    const pt = `GenPicks_${st.name}`;
    sm.line(`type ${pt} = { ${st.picks.map(([n, , t]) => `f_${n}: ${t}`).join(", ")} }`);
    sm.line(`pure def dom_${st.name}(s: GenAbs): Set[${pt}] = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  gen_v(${local(enumerate(st.picks, "true"))})`);
    sm.line(`}`);
    sm.line(`pure def in_${st.name}(s: GenAbs, p: ${pt}): bool = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks)}`);
    sm.line(`  gen_v(${local(member(st.picks, "true"))})`);
    sm.line(`}`);
    // For Sim: the picks' domains but those Cover vouches for (an
    // outcome or an effect of other leases), whose sets Cover is built from.
    const own = st.picks.filter(([, , , covered]) => covered === undefined);
    const ownMember = member(own, st.cond ?? "true");
    sm.line(`pure def sim_in_${st.name}(s: GenAbs, p: ${pt}): bool = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(own, ownMember)}`);
    sm.line(`  gen_v(${local(ownMember)})`);
    sm.line(`}`);
    sm.line(`pure def ok_${st.name}(s: GenAbs, p: ${pt}): bool = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, st.guard)}`);
    sm.line(`  gen_v(${local(st.guard)})`);
    sm.line(`}`);
    sm.line(`pure def next_${st.name}(s: GenAbs, p: ${pt}): GenAbs = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, [...st.binds, record(st.set)].join(" "))}`);
    for (const b of st.binds) sm.line(`  ${local(b)}`);
    sm.line(`  gen_v(${local(record(st.set))})`);
    sm.line(`}`);
  }

  /** A step `name` of the abstract instance, with picks `w`, as an action. */
  const run = (mod, name, w) =>
    `all { in_${name}(gen_state, ${w}), ok_${name}(gen_state, ${w}), ${mod.assign(Object.fromEntries(fields.map(([f]) => [f, `next_${name}(gen_state, ${w}).${f}`])))} }`;

  function abstractInstance(name) {
    const V = absV;
    const mod = new Module(name, partImports);
    mod.lines.push(`  import ${base}_steps.* from "./${base}_steps"`);
    for (const f of fields) mod.variable(f[0], fieldType(f, V));
    mod.line(`val vars = (${mod.vars.join(", ")})`);
    mod.line(
      `action init = ${mod.assign(Object.fromEntries(fields.map(([f, , i]) => [f, i(V)])))}`,
    );
    mod.line(`val gen_state = ${record({})}`);
    const actions = [];
    const fair = ["true"];
    for (const st of absSteps) {
      mod.line(
        `action ${st.name} = { nondet p = dom_${st.name}(gen_state).oneOf() ${run(mod, st.name, "p")} }`,
      );
      actions.push(st.name);
      // Reads are fair: the reader reads each message.
      if (st.fair) fair.push(`weakFair(${st.name}, vars)`);
    }
    // The contracts' fair steps: a guarded send of one of their answers.
    for (const [kName, k] of contracts) {
      const g = `gen_p_${kName}_g`;
      const e = `gen_p_${kName}_e`;
      const pr = k.progress;
      if (pr?.steps !== undefined) {
        const sends = Object.entries(pr.answers ?? {}).map(
          ([port, t]) =>
            `{ nondet m = ${sub(t, { g, e, k: "k" })}.oneOf() ${run(mod, `${kName}_${port}_send`, "{ f_m: m }")} }`,
        );
        mod.line(
          `action ${kName}_step_of(k) = all { ${sub(pr.pending, { g, e, k: "k" })}, any { ${sends.join(", ")} } }`,
        );
        fair.push(`${pr.steps}.forall(k => weakFair(${kName}_step_of(k), vars))`);
      }
      if (pr?.globalSteps !== undefined) {
        const sends = Object.entries(pr.globalAnswers ?? {}).map(
          ([port, t]) =>
            `{ nondet m = ${sub(t, { g, k: "k" })}.oneOf() ${run(mod, `${kName}_${port}_sendG`, "{ f_m: m }")} }`,
        );
        mod.line(
          `action ${kName}_gstep_of(k) = all { ${sub(pr.globalPending, { g, k: "k" })}, any { ${sends.join(", ")} } }`,
        );
        fair.push(`${pr.globalSteps}.forall(k => weakFair(${kName}_gstep_of(k), vars))`);
      }
    }
    mod.line(`action step = any { ${actions.join(", ")} }`);
    mod.line();
    const checks = [];
    for (const link of assumed.keys()) {
      mod.line(`val A_${link} = not(gen_broke_${link})`);
      checks.push({ name: `A:${link}`, invariant: `A_${link}` });
    }
    for (const [o, ob] of observers) {
      const invariants = entries(ob.invariants).map(([, t]) =>
        sub(t, { g: `gen_o_${o}_g`, e: `gen_o_${o}_e` }),
      );
      mod.line(`val S_${o} = and { true, ${invariants.join(", ")} }`);
      checks.push({ name: `S:${o}`, invariant: `S_${o}` });
    }
    const formed = contracts.flatMap(([kName, k]) => [
      wellFormedAbout(k, `gen_p_${kName}_g`, `gen_p_${kName}_e`),
      wellFormedGlobal(k, `gen_p_${kName}_g`),
      ...Object.values(k.out ?? {}).map((p) =>
        p.universe === undefined || p.globalUniverse === undefined
          ? "true"
          : `${p.universe}.intersect(${p.globalUniverse}) == Set()`,
      ),
    ]);
    mod.line(`val formed = and { true, ${formed.join(", ")} }`);
    checks.push({ name: `V:${key}:formed`, invariant: "formed" });
    mod.line(`temporal fairness = and { ${fair.join(", ")} }`);
    for (const [o, ob] of observers) {
      if (ob.progress === undefined) continue;
      const res = [];
      if (ob.progress.steps !== undefined) {
        const pending = sub(ob.progress.pending, { g: `gen_o_${o}_g`, e: `gen_o_${o}_e`, k: "k" });
        res.push(`${ob.progress.steps}.forall(k => (${pending}).leadsTo(not(${pending})))`);
      }
      if (ob.progress.globalSteps !== undefined) {
        const pending = sub(ob.progress.globalPending, { g: `gen_o_${o}_g`, k: "k" });
        res.push(`${ob.progress.globalSteps}.forall(k => (${pending}).leadsTo(not(${pending})))`);
      }
      mod.line(`temporal progress_${o} = fairness implies and { true, ${res.join(", ")} }`);
      checks.push({ name: `S:${o}:progress`, temporal: `progress_${o}` });
    }
    mod.line(`temporal noDeadEnd = always(enabled(step))`);
    checks.push({ name: `V:${key}:noDeadEnd`, temporal: "noDeadEnd" });
    // With no fair steps, fairness is `true`, and needs no witness.
    if (fair.length > 1) {
      mod.line(`temporal fairnessSatisfiable = not(fairness)`);
      checks.push({
        name: `V:${key}:fairness`,
        temporal: "fairnessSatisfiable",
        expect: "violation",
      });
    }
    for (const [o, ob] of observers) {
      for (const [w, t] of entries(ob.witnesses)) {
        mod.line(`val W_${o}_${w} = ${sub(t, { g: `gen_o_${o}_g`, e: `gen_o_${o}_e` })}`);
        checks.push({ name: `W:${o}:${w}`, invariant: `W_${o}_${w}`, expect: "violation" });
      }
    }
    return { name, text: mod.text(), checks, abstract: true };
  }

  // The concrete instance, for Sim; its queues hold up to two frames.
  function symbolicInstance(name) {
    const V = variant(false);
    const nondets = [];
    const nd = (set) => {
      const n = `gen_n${String(nondets.length)}`;
      nondets.push(`nondet ${n} = ${set}.oneOf()`);
      return n;
    };
    return simulationModule({
      name,
      check: `Sim:${key}`,
      imports: partImports,
      stepsModule: `${base}_steps`,
      variables: fields.map((f) => [f[0], fieldType(f, V)]),
      concType,
      // Of a queue, the messages about the lease or global, renumbered.
      proj: fields.map(([f, , , kind]) => {
        if (kind === "entry") return `${f}: s.${f}.get(i)`;
        if (kind === "link") {
          return `${f}: s.${f}.select(gen_fr => gen_fr.to == -1 or gen_fr.to == i).foldl(List(), (gen_acc, gen_fr) => gen_acc.append({ to: if (gen_fr.to == -1) -1 else 0, m: gen_fr.m }))`;
        }
        return `${f}: s.${f}`;
      }),
      init: Object.fromEntries(fields.map(([f, , i]) => [f, i(V)])),
      absInit: `{ ${fields.map(([f, , i]) => `${f}: ${i(absV)}`).join(", ")} }`,
      nondets,
      values: fields.map(([f, t, , kind]) => {
        const where = `${base}.${f}`;
        if (kind === "link") return [f, arbitraryFrames(types, t, nd, where)];
        const one = () => arbitrary(types, t, nd, where);
        return [f, kind === "entry" ? `Map(0 -> ${one()}, 1 -> ${one()})` : one()];
      }),
      record,
      steps: steps(V),
    });
  }

  return [
    { name: sm.name, text: sm.text(), checks: [], helper: true },
    symbolicInstance(base),
    abstractInstance(`${base}_abstract`),
  ];
}
