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

export function componentModules(m, cName, aName) {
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
  const inU = (u, x) => `${u}.contains(${x})`;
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
    const aboutSet = (x, other, start) => {
      const set = { ...start, gen_cg: "r.g" };
      const broke = other ? [inU(ce.universe, "r.e")] : [];
      const leases = other ? [] : [[x, (q) => `r.out_${q}`]];
      const o = outputs(leases, (q) => `r.glob_${q}`, set);
      const res = finish(o.set, [...broke, ...o.ok]);
      if (!other) res.gen_ce = V.set("gen_ce", x, "r.e");
      return res;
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
        broke.push(`${ce.universe}.forall(e => ${inU(ce.universe, `${each("e")}.e`)})`);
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
    const closure = (each) =>
      `range(0, ${fx.universe}.size()).foldl(Set(${fx.zero}), (gen_acc, _) => gen_acc.union(tuples(gen_acc, ${ce.universe}.map(gen_e => ${each("gen_e")}.f)).map(((gen_a, gen_b)) => ${sub(fx.plus, { a: "gen_a", b: "gen_b" })})))`;

    for (const [port, p] of entries(c.in)) {
      const a = m.assumptions[c.assumes[port]];
      const aE = entryOf(a);
      const kin = k.in?.[port];
      if (p.about !== undefined && a.may !== undefined) {
        const x = abstract ? "i" : "x";
        const ee = V.get(`gen_ee_${port}`, x);
        const start = { [`ee_${port}:${x}`]: sub(a.sent, { e: ee, m: "m" }) };
        if (kin?.about !== undefined)
          start[`ae:${x}`] = sub(kin.about, { e: V.get("gen_ae", x), m: "m" });
        const set = aboutSet(x, false, start);
        // finish() wrote the assumption's and contract's entries; keep them.
        out.push({
          name: `c_${port}_about`,
          picks: [
            ...(abstract ? [] : [["x", "LEASES"]]),
            [
              "m",
              `${a.universe}.filter(gen_m => ${sub(a.may, { g: `gen_eg_${port}`, e: ee, m: "gen_m" })})`,
            ],
          ],
          cond: "true",
          guard: running,
          binds: [`val r = ${sub(p.about, { g: "gen_cg", e: V.get("gen_ce", x), m: "m" })}`],
          set,
          sim: abstract
            ? undefined
            : (i) =>
                `if (${i} == x) ${simCheck(`c_${port}_about`, i, "{ f_m: m }")} else ${simCheck(`c_${port}_other`, i, `{ f_ee: gen_ee_${port}.get(x), f_m: m, f_ce: gen_ce.get(x) }`)}`,
        });
        if (abstract) {
          out.push({
            name: `c_${port}_other`,
            picks: [
              ["ee", aE.universe],
              [
                "m",
                `${a.universe}.filter(gen_m => ${sub(a.may, { g: `gen_eg_${port}`, e: "ee", m: "gen_m" })})`,
              ],
              ["ce", ce.universe],
            ],
            cond: "true",
            guard: running,
            binds: [`val r = ${sub(p.about, { g: "gen_cg", e: "ce", m: "m" })}`],
            set: aboutSet("other", true, {}),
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
                ["m", mset],
                ["fo", closure(each)],
              ]
            : [["m", mset]],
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
          ...(abstract ? [] : [["x", "LEASES"]]),
          ["v", c.events.all],
          ["r", sub(c.events.step, { g: "gen_cg", e: V.get("gen_ce", x), v: "v" })],
        ],
        cond: "true",
        guard: running,
        binds: [],
        set: aboutSet(x, false, {}),
        keys: abstract
          ? [["v", fairSet]]
          : [
              ["x", "LEASES"],
              ["v", fairSet],
            ],
        sim: abstract
          ? undefined
          : (i) =>
              `if (${i} == x) ${simCheck("c_event", i, "{ f_v: v, f_r: r }")} else ${simCheck("c_event_other", i, "{ f_ce: gen_ce.get(x), f_v: v, f_r: r }")}`,
      });
      if (abstract) {
        out.push({
          name: "c_event_other",
          picks: [
            ["ce", ce.universe],
            ["v", c.events.all],
            ["r", sub(c.events.step, { g: "gen_cg", e: "ce", v: "v" })],
          ],
          cond: "true",
          guard: running,
          binds: [],
          set: aboutSet("other", true, {}),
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
              ["v", vset],
              ["fo", closure(each)],
            ]
          : [["v", vset]],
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
      picks: [["gen_u", "Set(0)"]],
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
    return `{ val pre = gen_proj(gen_pre, ${i}) val w = ${w} in_${name}(pre, w) and ok_${name}(pre, w) and gen_same(next_${name}(pre, w), gen_proj(gen_post, ${i})) }`;
  }

  // In the steps module, the state is bound to locals renamed `l<field>`:
  // Quint's TLA+ output can't have a local named like a variable of a
  // module importing it.
  const stateBinds = (s) => fields.map(([f]) => `val l${f} = gen_abs(${s}).${f}`).join("\n    ");
  const fieldNames = new RegExp(`(?<![.\\w])(${fields.map(([f]) => f).join("|")})(?![\\w:])`, "g");
  const local = (text) => text.replace(fieldNames, "l$1");
  const absType = `{ ${fields.map(([f, t]) => `${f}: ${t}`).join(", ")} }`;
  const record = (set) => `{ ${fields.map(([f]) => `${f}: ${set[f] ?? f}`).join(", ")} }`;

  // The steps module: the abstract instance's steps, and the monitors' helpers.
  const absV = variant(true);
  const absSteps = steps(absV);
  const sm = new Module(`${base}_steps`, partImports);
  sm.line(`type GenAbs = ${absType}`);
  sm.line(
    `/** Gives an abstract state its type, which Quint can't infer from a field access alone. */`,
  );
  sm.line(`pure def gen_abs(s: GenAbs): GenAbs = s`);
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
    sm.line(`pure def dom_${st.name}(s) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  gen_v(${local(enumerate(st.picks, st.cond))})`);
    sm.line(`}`);
    sm.line(`pure def in_${st.name}(s, p) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks)}`);
    sm.line(`  gen_v(${local(member(st.picks, st.cond))})`);
    sm.line(`}`);
    sm.line(`pure def ok_${st.name}(s, p) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, st.guard)}`);
    sm.line(`  gen_v(${local(st.guard)})`);
    sm.line(`}`);
    sm.line(`pure def next_${st.name}(s, p) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, [...st.binds, record(st.set)].join(" "))}`);
    for (const b of st.binds) sm.line(`  ${local(b)}`);
    sm.line(`  gen_v(${local(record(st.set))})`);
    sm.line(`}`);
  }

  /** The variables, init, actions and checks common to both instances. */
  function instance(V, stepsOf, name) {
    const abstract = V.abstract;
    const mod = new Module(name, partImports);
    mod.lines.push(`  import ${base}_steps.* from "./${base}_steps"`);
    if (!abstract) {
      for (const [constant, type] of entries(m.constants)) mod.line(`const ${constant}: ${type}`);
      mod.line(`pure val LEASES = ${m.constants?.N === undefined ? "Set(0)" : "0.to(N - 1)"}`);
    }
    for (const [f, t, , indexed] of fields) mod.variable(f, indexed ? V.mapType(t) : t);
    if (!abstract) mod.variable("gen_sim", "bool");
    mod.line(`val vars = (${mod.vars.join(", ")})`);
    const init = Object.fromEntries(fields.map(([f, , i]) => [f, i(V)]));
    if (!abstract) {
      // The initial state projects, for every lease, onto the abstract one.
      const absInit = `{ ${fields.map(([f, , i]) => `${f}: ${i(absV)}`).join(", ")} }`;
      init.gen_sim = `not(LEASES.forall(i => gen_same(gen_proj(${record(init)}, i), ${absInit})))`;
    }
    mod.line(`action init = ${mod.assign(init)}`);
    mod.line(`val gen_state = ${record({})}`);
    if (!abstract) {
      mod.line(`/** The abstract state of representative lease \`i\`. */`);
      mod.line(
        `pure def gen_proj(s, i) = { ${fields.map(([f, , , indexed]) => `${f}: ${indexed ? `s.${f}.get(i)` : `s.${f}`}`).join(", ")} }`,
      );
    }
    const actions = [];
    const fair = ["true"];
    for (const st of stepsOf) {
      const body = (filter) => {
        const lines = [];
        if (abstract) {
          lines.push(`nondet p = dom_${st.name}(gen_state)${filter}.oneOf()`);
          lines.push(
            `all { ok_${st.name}(gen_state, p), ${mod.assign(Object.fromEntries(fields.map(([f]) => [f, `next_${st.name}(gen_state, p).${f}`])))} }`,
          );
        } else {
          lines.push(`nondet p = ${enumerate(st.picks, st.cond)}${filter}.oneOf()`);
          lines.push(bindPicks(st.picks));
          lines.push(`all {`);
          lines.push(`  ${st.guard},`);
          for (const b of st.binds) lines.push(`  ${b}`);
          lines.push(`  val gen_pre = gen_state`);
          lines.push(`  val gen_post = ${record(st.set)}`);
          const sim = st.sim === undefined ? "true" : `LEASES.forall(i => ${st.sim("i")})`;
          lines.push(
            `  ${mod.assign({ ...Object.fromEntries(fields.map(([f]) => [f, `gen_post.${f}`])), gen_sim: `(gen_sim or not(${sim}))` })},`,
          );
          lines.push(`}`);
        }
        return lines.join("\n    ");
      };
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
          abstract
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
    }
    const r = [
      "not(gen_broke)",
      ...accepts,
      V.forall((x) => wellFormedAbout(k, "gen_ag", V.get("gen_ae", x))),
      wellFormedGlobal(k, "gen_ag"),
      monoidLaws(fx),
      V.forall((x) => inU(ce.universe, V.get("gen_ce", x))),
      V.forall((x) => inU(ke.universe, V.get("gen_ae", x))),
      ...universeChecks(m, c, k, assumptions),
    ];
    mod.line(`val R = and { ${r.join(", ")} }`);
    const local = entries(c.properties?.invariants).map(([, t]) =>
      V.forall((x) => sub(t, { g: "gen_cg", e: V.get("gen_ce", x) })),
    );
    mod.line(`val L = and { true, ${local.join(", ")} }`);
    if (!abstract) {
      mod.line(`/** Every step mapped onto an abstract one; the initial state too. */`);
      mod.line(`val Sim = not(gen_sim)`);
    }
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
    if (progress.length > 0)
      mod.line(`temporal P = fairness implies and { ${progress.join(", ")} }`);
    mod.line(`temporal noDeadEnd = always(enabled(step))`);
    mod.line(`temporal fairnessSatisfiable = not(fairness)`);
    const witnesses = entries(c.properties?.witnesses);
    for (const [w, t] of witnesses) {
      mod.line(
        `val W_${w} = ${V.forall((x) => sub(t, { g: "gen_cg", e: V.get("gen_ce", x), c: "gen_ag", d: V.get("gen_ae", x) }))}`,
      );
    }
    const id = `${cName}/${aName}`;
    const checks = [
      { name: `R:${id}`, invariant: "R" },
      { name: `L:${cName}`, invariant: "L" },
      ...(abstract ? [] : [{ name: `Sim:${id}`, invariant: "Sim" }]),
      ...(progress.length === 0 ? [] : [{ name: `P:${id}`, temporal: "P" }]),
      { name: `V:${id}:noDeadEnd`, temporal: "noDeadEnd" },
      { name: `V:${id}:fairness`, temporal: "fairnessSatisfiable", expect: "violation" },
      ...witnesses.map(([w]) => ({
        name: `W:${id}:${w}`,
        invariant: `W_${w}`,
        expect: "violation",
      })),
    ];
    return { name, text: mod.text(), checks, abstract };
  }

  // The initial states: the concrete one projects onto the abstract one (checked in Sim's init).
  const concrete = instance(variant(false), steps(variant(false)), base);
  const abstractMod = instance(absV, absSteps, `${base}_abstract`);
  return [{ name: sm.name, text: sm.text(), checks: [], helper: true }, concrete, abstractMod];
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
// S: the contracts composed, with the assumptions and observers
//
// As for R, three modules: the abstract steps as pure functions, the
// abstract instance, and the concrete one, which checks that each of its
// steps maps onto an abstract step for every representative lease: a step
// about lease `i`, or global, onto the abstract step with the same message;
// a step about another lease onto a stutter.

export function systemModules(m, prefix) {
  const base = `S_${prefix}`;
  const contracts = entries(m.contracts);
  const observers = entries(m.observers);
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
  const partImports = [
    ...new Set([
      ...(m.modules?.vocabulary ?? []),
      ...contracts.map(([, k]) => k.module),
      ...[...assumed.values()].map((a) => a.module),
      ...observers.map(([, o]) => o.module),
    ]),
  ];
  const linkOf = (part, dir, port) =>
    entries(m.links).find(([, l]) => l[dir === "out" ? "from" : "to"] === `${part}.${port}`)[0];
  const typeOf = (link) => {
    const [part, port] = m.links[link].from.split(".");
    return m.contracts[part].out[port].type;
  };
  // [name, type, init(V), kind]: kind "entry" (indexed), "link", "broke", or shared.
  const fields = [];
  for (const [k, c] of contracts) {
    fields.push([`gen_p_${k}_g`, c.shared.type, () => c.shared.init]);
    fields.push([`gen_p_${k}_e`, entryOf(c).type, (V) => V.init(entryOf(c).init), "entry"]);
  }
  for (const link of Object.keys(m.links ?? {})) {
    fields.push([`gen_l_${link}`, `List[{ to: int, m: ${typeOf(link)} }]`, () => "List()", "link"]);
  }
  for (const [link, a] of assumed) {
    fields.push([`gen_m_${link}_g`, a.shared.type, () => a.shared.init]);
    fields.push([`gen_m_${link}_e`, entryOf(a).type, (V) => V.init(entryOf(a).init), "entry"]);
    fields.push([`gen_broke_${link}`, "bool", () => "false", "broke"]);
  }
  for (const [o, ob] of observers) {
    fields.push([`gen_o_${o}_g`, ob.shared.type, () => ob.shared.init]);
    fields.push([`gen_o_${o}_e`, entryOf(ob).type, (V) => V.init(entryOf(ob).init), "entry"]);
  }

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
      for (const [into, a] of assumed) {
        const t = a.observes?.[port];
        if (t === undefined || m.links[into].to.split(".")[0] !== kName) continue;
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
    const out = [];
    for (const [kName, k] of contracts) {
      const g = `gen_p_${kName}_g`;
      const e = `gen_p_${kName}_e`;
      for (const [port, p] of entries(k.in)) {
        const link = linkOf(kName, "in", port);
        const l = `gen_l_${link}`;
        const a = assumed.get(link);
        const at = "f.to";
        const about = {
          [l]: `${l}.tail()`,
          ...(p.about === undefined
            ? {}
            : { [e]: V.set(e, at, sub(p.about, { e: ent(e, at), m: "f.m" })) }),
          ...taps(link, "read", at, "f.m"),
        };
        if (a !== undefined) {
          if (a.sent !== undefined) {
            about[`gen_m_${link}_e`] = V.set(
              `gen_m_${link}_e`,
              at,
              sub(a.sent, { e: ent(`gen_m_${link}_e`, at), m: "f.m" }),
            );
          }
          about[`gen_broke_${link}`] =
            `(gen_broke_${link} or not(${a.may === undefined ? "false" : sub(a.may, { g: `gen_m_${link}_g`, e: ent(`gen_m_${link}_e`, at), m: "f.m" })}))`;
        }
        const global = {
          [l]: `${l}.tail()`,
          ...(p.global === undefined ? {} : { [g]: sub(p.global, { g, m: "f.m" }) }),
          ...taps(link, "read", null, "f.m"),
        };
        if (a !== undefined) {
          if (a.sentGlobal !== undefined)
            global[`gen_m_${link}_g`] = sub(a.sentGlobal, { g: `gen_m_${link}_g`, m: "f.m" });
          global[`gen_broke_${link}`] =
            `(gen_broke_${link} or not(${a.mayGlobal === undefined ? "false" : sub(a.mayGlobal, { g: `gen_m_${link}_g`, m: "f.m" })}))`;
        }
        const set = {};
        for (const v of new Set([...Object.keys(about), ...Object.keys(global)])) {
          set[v] = `if (f.to == -1) ${global[v] ?? v} else ${about[v] ?? v}`;
        }
        out.push({
          name: `${kName}_${port}_read`,
          picks: [["gen_u", "Set(0)"]],
          guard: `${l}.length() > 0`,
          binds: [`val f = ${l}.head()`],
          set,
          fair: [],
          sim: abstract
            ? undefined
            : (i) =>
                `if (${l}.head().to == -1 or ${l}.head().to == ${i}) ${simCheck(`${kName}_${port}_read`, i, "{ f_gen_u: 0 }")} else ${stutter(i)}`,
        });
      }
      for (const [port, p] of entries(k.out)) {
        const link = linkOf(kName, "out", port);
        const l = `gen_l_${link}`;
        if (p.may !== undefined) {
          out.push({
            name: `${kName}_${port}_send`,
            picks: [...(abstract ? [] : [["x", "LEASES"]]), ["m", p.universe]],
            guard: sub(p.may, { g, e: ent(e, x), m: "m" }),
            binds: [],
            set: {
              [e]: V.set(e, x, sub(p.sent, { e: ent(e, x), m: "m" })),
              [l]: `${l}.append({ to: ${x}, m: m })`,
              ...taps(link, "send", x, "m"),
              ...observes(kName, port, x, "m"),
            },
            sim: abstract
              ? undefined
              : (i) =>
                  `if (x == ${i}) ${simCheck(`${kName}_${port}_send`, i, "{ f_m: m }")} else ${stutter(i)}`,
          });
        }
        if (p.mayGlobal !== undefined) {
          out.push({
            name: `${kName}_${port}_sendG`,
            picks: [["m", p.globalUniverse]],
            guard: sub(p.mayGlobal, { g, m: "m" }),
            binds: [],
            set: {
              [g]: sub(p.sentGlobal, { g, m: "m" }),
              [l]: `${l}.append({ to: -1, m: m })`,
              ...taps(link, "send", null, "m"),
              ...observes(kName, port, null, "m"),
            },
            sim: abstract ? undefined : (i) => simCheck(`${kName}_${port}_sendG`, i, "{ f_m: m }"),
          });
        }
      }
    }
    const finals = contracts
      .map(([kName, k]) => sub(k.final, { g: `gen_p_${kName}_g` }))
      .join(" and ");
    out.push({
      name: "finished",
      picks: [["gen_u", "Set(0)"]],
      guard: finals,
      binds: [],
      set: {},
      sim: abstract ? undefined : (i) => simCheck("finished", i, "{ f_gen_u: 0 }"),
    });
    return out;
  }

  /** The fair steps of every contract: a guarded send of one of its answers. */
  function fairSteps(V, mod) {
    const abstract = V.abstract;
    const fair = ["true"];
    const actions = [];
    for (const [kName, k] of contracts) {
      const g = `gen_p_${kName}_g`;
      const e = `gen_p_${kName}_e`;
      const pr = k.progress;
      if (pr?.steps !== undefined) {
        const at = abstract ? "0" : "x";
        const params = abstract ? "k" : "x, k";
        const sends = Object.entries(pr.answers ?? {}).map(([port, t]) => {
          const name = `${kName}_${port}_send`;
          const w = abstract ? "{ f_m: m }" : "{ f_x: x, f_m: m }";
          return `{ nondet m = ${sub(t, { g, e: V.get(e, at), k: "k" })}.oneOf() ${run(name, w, abstract)} }`;
        });
        mod.line(
          `action ${kName}_step_of(${params}) = all { ${sub(pr.pending, { g, e: V.get(e, at), k: "k" })}, any { ${sends.join(", ")} } }`,
        );
        fair.push(
          abstract
            ? `${pr.steps}.forall(k => weakFair(${kName}_step_of(k), vars))`
            : `LEASES.forall(x => ${pr.steps}.forall(k => weakFair(${kName}_step_of(x, k), vars)))`,
        );
        actions.push(
          abstract
            ? `{ nondet k = ${pr.steps}.oneOf() ${kName}_step_of(k) }`
            : `{ nondet x = LEASES.oneOf() nondet k = ${pr.steps}.oneOf() ${kName}_step_of(x, k) }`,
        );
      }
      if (pr?.globalSteps !== undefined) {
        const sends = Object.entries(pr.globalAnswers ?? {}).map(
          ([port, t]) =>
            `{ nondet m = ${sub(t, { g, k: "k" })}.oneOf() ${run(`${kName}_${port}_sendG`, "{ f_m: m }", abstract)} }`,
        );
        mod.line(
          `action ${kName}_gstep_of(k) = all { ${sub(pr.globalPending, { g, k: "k" })}, any { ${sends.join(", ")} } }`,
        );
        fair.push(`${pr.globalSteps}.forall(k => weakFair(${kName}_gstep_of(k), vars))`);
      }
    }
    return fair;
  }

  /** A step `name` with picks `w`, as an action of the instance. */
  let run = () => "";

  function simCheck(name, i, w) {
    return `{ val pre = gen_proj(gen_pre, ${i}) val w = ${w} in_${name}(pre, w) and ok_${name}(pre, w) and gen_same(next_${name}(pre, w), gen_proj(gen_post, ${i})) }`;
  }
  function stutter(i) {
    return `gen_same(gen_proj(gen_pre, ${i}), gen_proj(gen_post, ${i}))`;
  }

  const absType = `{ ${fields.map(([f, t]) => `${f}: ${t}`).join(", ")} }`;
  const record = (set) => `{ ${fields.map(([f]) => `${f}: ${set[f] ?? f}`).join(", ")} }`;
  const stateBinds = (s) => fields.map(([f]) => `val l${f} = gen_abs(${s}).${f}`).join("\n    ");
  const fieldNames = new RegExp(`(?<![.\\w])(${fields.map(([f]) => f).join("|")})(?![\\w:])`, "g");
  const local = (text) => text.replace(fieldNames, "l$1");

  const absV = variant(true);
  const absSteps = steps(absV);
  const sm = new Module(`${base}_steps`, partImports);
  sm.line(`type GenAbs = ${absType}`);
  sm.line(
    `/** Gives an abstract state its type, which Quint can't infer from a field access alone. */`,
  );
  sm.line(`pure def gen_abs(s: GenAbs): GenAbs = s`);
  sm.line(
    `/** Starts a body with a name: one starting with a parenthesis would continue the binding before it as a call. */`,
  );
  sm.line(`pure def gen_v(x) = x`);
  sm.line(`/** Two abstract states agree but on whether a check failed. */`);
  sm.line(
    `pure def gen_same(a: GenAbs, b: GenAbs): bool = ${fields
      .filter(([, , , kind]) => kind !== "broke")
      .map(([f]) => `a.${f} == b.${f}`)
      .join(" and ")}`,
  );
  for (const st of absSteps) {
    sm.line(`pure def dom_${st.name}(s) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  gen_v(${local(enumerate(st.picks, "true"))})`);
    sm.line(`}`);
    sm.line(`pure def in_${st.name}(s, p) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks)}`);
    sm.line(`  gen_v(${local(member(st.picks, "true"))})`);
    sm.line(`}`);
    sm.line(`pure def ok_${st.name}(s, p) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, st.guard)}`);
    sm.line(`  gen_v(${local(st.guard)})`);
    sm.line(`}`);
    sm.line(`pure def next_${st.name}(s, p) = {`);
    sm.line(`  ${stateBinds("s")}`);
    sm.line(`  ${bindPicks(st.picks, [...st.binds, record(st.set)].join(" "))}`);
    for (const b of st.binds) sm.line(`  ${local(b)}`);
    sm.line(`  gen_v(${local(record(st.set))})`);
    sm.line(`}`);
  }

  function instance(V, stepsOf, name) {
    const abstract = V.abstract;
    const mod = new Module(name, partImports);
    mod.lines.push(`  import ${base}_steps.* from "./${base}_steps"`);
    if (!abstract) {
      for (const [constant, type] of entries(m.constants)) mod.line(`const ${constant}: ${type}`);
      mod.line(`pure val LEASES = ${m.constants?.N === undefined ? "Set(0)" : "0.to(N - 1)"}`);
    }
    for (const [f, t, , kind] of fields) mod.variable(f, kind === "entry" ? V.mapType(t) : t);
    if (!abstract) mod.variable("gen_sim", "bool");
    mod.line(`val vars = (${mod.vars.join(", ")})`);
    const init = Object.fromEntries(fields.map(([f, , i]) => [f, i(V)]));
    if (!abstract) {
      const absInit = `{ ${fields.map(([f, , i]) => `${f}: ${i(absV)}`).join(", ")} }`;
      init.gen_sim = `not(LEASES.forall(i => gen_same(gen_proj(${record(init)}, i), ${absInit})))`;
    }
    mod.line(`action init = ${mod.assign(init)}`);
    mod.line(`val gen_state = ${record({})}`);
    if (!abstract) {
      mod.line(
        `/** The abstract state of representative lease \`i\`: its entries, and the messages about it or global, renumbered. */`,
      );
      const proj = fields.map(([f, , , kind]) => {
        if (kind === "entry") return `${f}: s.${f}.get(i)`;
        if (kind === "link") {
          return `${f}: s.${f}.select(gen_fr => gen_fr.to == -1 or gen_fr.to == i).foldl(List(), (gen_acc, gen_fr) => gen_acc.append({ to: if (gen_fr.to == -1) -1 else 0, m: gen_fr.m }))`;
        }
        return `${f}: s.${f}`;
      });
      mod.line(`pure def gen_proj(s, i) = { ${proj.join(", ")} }`);
    }
    const byName = Object.fromEntries(stepsOf.map((st) => [st.name, st]));
    run = (stepName, w, isAbstract) => {
      const st = byName[stepName];
      if (isAbstract) {
        return `all { in_${stepName}(gen_state, ${w}), ok_${stepName}(gen_state, ${w}), ${mod.assign(Object.fromEntries(fields.map(([f]) => [f, `next_${stepName}(gen_state, ${w}).${f}`])))} }`;
      }
      // Concrete: bind the picks from `w`, then the step's guard, and the check.
      return `{ val p = ${w} ${bindPicks(st.picks)} ${concreteBody(st)} }`;
    };
    const concreteBody = (st) => {
      const lines = [`all {`, `  ${st.guard},`];
      for (const b of st.binds) lines.push(`  ${b}`);
      lines.push(`  val gen_pre = gen_state`);
      lines.push(`  val gen_post = ${record(st.set)}`);
      const sim = st.sim === undefined ? "true" : `LEASES.forall(i => ${st.sim("i")})`;
      lines.push(
        `  ${mod.assign({ ...Object.fromEntries(fields.map(([f]) => [f, `gen_post.${f}`])), gen_sim: `(gen_sim or not(${sim}))` })},`,
      );
      lines.push(`}`);
      return lines.join("\n    ");
    };
    const actions = [];
    for (const st of stepsOf) {
      if (abstract) {
        mod.line(
          `action ${st.name} = { nondet p = dom_${st.name}(gen_state).oneOf() ${run(st.name, "p", true)} }`,
        );
      } else {
        mod.line(
          `action ${st.name} = {\n    nondet p = ${enumerate(st.picks, "true")}.oneOf()\n    ${bindPicks(st.picks)}\n    ${concreteBody(st)}\n  }`,
        );
      }
      actions.push(st.name);
    }
    // Reads are fair: the reader reads each message.
    const fair = fairSteps(V, mod);
    for (const st of stepsOf.filter((s) => s.name.endsWith("_read")))
      fair.push(`weakFair(${st.name}, vars)`);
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
    const disjoint = contracts.flatMap(([, k]) =>
      Object.values(k.out ?? {}).map((p) =>
        p.universe === undefined || p.globalUniverse === undefined
          ? "true"
          : `${p.universe}.intersect(${p.globalUniverse}) == Set()`,
      ),
    );
    mod.line(`val S = and { true, ${[...invariants, ...formed, ...disjoint].join(", ")} }`);
    if (!abstract) mod.line(`val Sim = not(gen_sim)`);
    mod.line(`temporal fairness = and { ${fair.join(", ")} }`);
    const progress = observers
      .filter(([, ob]) => ob.progress !== undefined)
      .flatMap(([o, ob]) => {
        const res = [];
        if (ob.progress.steps !== undefined) {
          res.push(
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
          res.push(`${ob.progress.globalSteps}.forall(k => (${pending}).leadsTo(not(${pending})))`);
        }
        return res;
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
      ...(abstract ? [] : [{ name: "Sim:S", invariant: "Sim" }]),
      { name: "S:progress", temporal: "progress" },
      { name: "V:S:noDeadEnd", temporal: "noDeadEnd" },
      { name: "V:S:fairness", temporal: "fairnessSatisfiable", expect: "violation" },
      ...witnesses.map(([w, def]) => ({ name: `W:S:${w}`, invariant: def, expect: "violation" })),
    ];
    return { name, text: mod.text(), checks, abstract };
  }

  const concreteMod = instance(variant(false), steps(variant(false)), base);
  const abstractMod = instance(absV, absSteps, `${base}_abstract`);
  return [{ name: sm.name, text: sm.text(), checks: [], helper: true }, concreteMod, abstractMod];
}
