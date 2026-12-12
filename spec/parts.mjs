// Checks a manifest of concrete parts and their abstractions (see
// "Concrete and abstract" in docs/formal-verification.md): the components'
// refinements with Apalache, each goal one step from every state within
// bounds where the part's invariants hold of every view; the assumptions'
// and observers' mappings in Lean, for any size; and the compositions of
// abstract parts with TLC. Generates a module per check into
// generated/refine/, and runs the goals in parallel, then TLC's checks.
//
//     node spec/parts.mjs [--jobs=N] [--lean-r] [goal name prefix...]
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, totalmem } from "node:os";
import { join, relative } from "node:path";

const spec = import.meta.dirname;
const quint = process.env.QUINT ?? join(spec, "..", "node_modules", ".bin", "quint");
const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const jobs = Number(
  option("jobs") ?? Math.max(1, Math.min(8, Math.floor(totalmem() / 2 ** 30 / 12))),
);
const only = args.filter((a) => !a.startsWith("--"));
/** Prove R in Lean too, as it is being moved there, instead of checking it with Apalache. */
const leanR = args.includes("--lean-r");

const entries = (o) => Object.entries(o ?? {});

// ---------------------------------------------------------------------------
// Types, from Quint's IR

/** Each module's type definitions, and the type of its `init`, by module. */
function readTypes(modules) {
  const dir = mkdtempSync(join(tmpdir(), "dp-wasm-types-"));
  try {
    const imports = modules.map(
      (n) => `  import ${n} as T_${n} from "${relative(dir, join(spec, n))}"`,
    );
    writeFileSync(join(dir, "types.qnt"), `module types {\n${imports.join("\n")}\n}\n`);
    const run = spawnSync(quint, ["parse", join(dir, "types.qnt"), "--out", join(dir, "ir.json")], {
      encoding: "utf8",
    });
    if (run.status !== 0) throw new Error(`quint parse: ${run.stdout}${run.stderr}`);
    const ir = JSON.parse(readFileSync(join(dir, "ir.json"), "utf8"));
    const typedefs = new Map();
    const inits = new Map();
    for (const mod of ir.modules) {
      for (const d of mod.declarations) {
        if (d.kind === "typedef" && d.type !== undefined)
          typedefs.set(d.name, { type: d.type, module: mod.name });
        if (d.kind === "def" && d.name === "init") inits.set(mod.name, d.typeAnnotation);
      }
    }
    return { typedefs, inits };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Builds Quint expressions of a type's values. `universe(t)`, every value,
 * its integers from `intSet` (a set expression), its lists and sets of up
 * to two elements. `arbitrary(t, nd, int)`, one value, symbolically: each
 * integer any (`int()` picks one), each set, list and map of up to `size`
 * entries, its elements and keys such picks. `qualify(module)` is the
 * prefix of a name defined in `module`, where it is imported.
 */
function values(types, intSet, qualify, size = 0) {
  const resolve = (t) => {
    if (t.kind !== "const") return t;
    const d = types.typedefs.get(t.name);
    if (d === undefined) throw new Error(`no type ${t.name}`);
    return { ...d.type, module: d.module };
  };
  /** Every value: a set expression. */
  const universe = (t0) => {
    const t = resolve(t0);
    switch (t.kind) {
      case "bool":
        return "Set(false, true)";
      case "int":
        if (intSet === undefined)
          throw new Error("an integer in a type whose values are enumerated");
        return intSet;
      case "rec": {
        const fs = t.fields.fields;
        if (fs.length === 1)
          return `${universe(fs[0].fieldType)}.map(gen_x => { ${fs[0].fieldName}: gen_x })`;
        const names = fs.map((_, i) => `gen_x${String(i)}`);
        return `tuples(${fs.map((f) => universe(f.fieldType)).join(", ")}).map(((${names.join(", ")})) => { ${fs.map((f, i) => `${f.fieldName}: ${names[i]}`).join(", ")} })`;
      }
      case "sum": {
        const q = qualify(t.module);
        const parts = t.fields.fields.map((f) =>
          isUnit(f.fieldType)
            ? `Set(${q}${f.fieldName})`
            : `${universe(f.fieldType)}.map(gen_y => ${q}${f.fieldName}(gen_y))`,
        );
        return parts.length === 1
          ? parts[0]
          : `${parts[0]}${parts
              .slice(1)
              .map((p) => `.union(${p})`)
              .join("")}`;
      }
      case "set":
        return `${universe(t.elem)}.powerset()`;
      case "list": {
        const u = universe(t.elem);
        return `Set(List()).union(${u}.map(gen_z => List(gen_z))).union(tuples(${u}, ${u}).map(((gen_z1, gen_z2)) => List(gen_z1, gen_z2)))`;
      }
      default:
        throw new Error(`no universe of a ${t.kind}`);
    }
  };
  const upTo = (f) => Array.from({ length: size }, f);
  /**
   * An arbitrary value: an expression over nondets added through `nd`, its
   * integers through `int`, constrained by what it passes to `cond`.
   * Integers that are elements of a set or keys of a map are picked distinct
   * and in increasing order: an unordered collection loses nothing by it,
   * and the solver searches no permutations.
   */
  const arbitrary = (t0, nd, int, cond) => {
    const t = resolve(t0);
    const any = (tt) => arbitrary(tt, nd, int, cond);
    /** `size` integers, increasing. */
    const ordered = () => {
      const ks = upTo(() => int());
      for (let i = 1; i < ks.length; i++) cond(`${ks[i - 1]} < ${ks[i]}`);
      return ks;
    };
    switch (t.kind) {
      case "bool":
        return nd("Set(false, true)");
      case "int":
        return int();
      case "rec":
        return `{ ${t.fields.fields.map((f) => `${f.fieldName}: ${any(f.fieldType)}`).join(", ")} }`;
      case "sum": {
        const q = qualify(t.module);
        return nd(
          `Set(${t.fields.fields.map((f) => (isUnit(f.fieldType) ? `${q}${f.fieldName}` : `${q}${f.fieldName}(${any(f.fieldType)})`)).join(", ")})`,
        );
      }
      case "set": {
        // Each of `size` elements, in or out.
        const elems = resolve(t.elem).kind === "int" ? ordered() : upTo(() => any(t.elem));
        const els = elems.map((e) => [e, nd("Set(false, true)")]);
        if (els.length === 0) return `Set()`;
        return `Set(${els.map(([e]) => e).join(", ")}).filter(gen_x => ${els.map(([e, b]) => `(gen_x == ${e} and ${b})`).join(" or ")})`;
      }
      case "list": {
        const els = upTo(() => any(t.elem));
        const prefixes = [
          `List()`,
          ...els.map((_, i) => `List(${els.slice(0, i + 1).join(", ")})`),
        ];
        return nd(`Set(${prefixes.join(", ")})`);
      }
      case "fun": {
        if (resolve(t.arg).kind !== "int") throw new Error("a map not from integers");
        // Each of `size` keys, present or not; the first of equal keys gives the value.
        const ents = ordered().map((k) => [k, nd("Set(false, true)"), any(t.res)]);
        if (ents.length === 0) return `Map()`;
        const has = ents.map(([k, b]) => `(gen_k == ${k} and ${b})`).join(" or ");
        const at = ents.reduceRight(
          (acc, [k, , val]) => (acc === null ? val : `if (gen_k == ${k}) ${val} else ${acc}`),
          null,
        );
        return `Set(${ents.map(([k]) => k).join(", ")}).filter(gen_k => ${has}).mapBy(gen_k => ${at})`;
      }
      default:
        throw new Error(`no arbitrary ${t.kind}`);
    }
  };
  return { universe, arbitrary };
}

/** The Quint text of a type annotation, its names qualified. */
function typeText(t, types, qualify) {
  switch (t.kind) {
    case "bool":
      return "bool";
    case "int":
      return "int";
    case "const": {
      const d = types.typedefs.get(t.name);
      return `${d === undefined ? "" : qualify(d.module)}${t.name}`;
    }
    default:
      throw new Error(`annotate init with a named type, not a ${t.kind}`);
  }
}

// ---------------------------------------------------------------------------
// Generation

/** A part's port's link: `dir` "to" for input ports, "from" for output ports. */
const portsOf = (m, part, dir) =>
  entries(m.links)
    .filter(([, l]) => l[dir]?.split(".")[0] === part)
    .map(([name, l]) => ({ link: name, port: l[dir].split(".")[1] }))
    .sort((a, b) => a.port.localeCompare(b.port));

class Module {
  constructor(name) {
    this.name = name;
    this.lines = [`module ${name} {`];
  }
  line(text = "") {
    this.lines.push(text === "" ? "" : `  ${text}`);
  }
  text() {
    return [...this.lines, "}", ""].join("\n");
  }
}

function imports(mod, m, x, qualified) {
  for (const v of [...(m.modules?.vocabulary ?? []), ...(x.vocabulary ?? [])]) {
    mod.line(`import ${v}.* from "../../${v}"`);
  }
  mod.line(`import ${x.module}.* from "../../${x.module}"`);
  for (const [q, module] of qualified) mod.line(`import ${module} as ${q} from "../../${module}"`);
}

/** The IR of abstraction `x`'s view type: `int`, or a type it defines. */
const viewType = (x) => (x.view === "int" ? { kind: "int" } : { kind: "const", name: x.view });

/**
 * Declares `vars` ([name, type IR]) and the view `gen_v`, and an `init` of
 * arbitrary values of each, symbolically: integers any, collections of up
 * to the abstraction's `size` entries, the view one `isView` holds of.
 * Returns `views()`, the views made of the integers of every variable: those
 * of which a goal assumes the invariant, as Apalache can't assume it of
 * every integer (assuming fewer instances is sound).
 */
function arbitraryInit(mod, types, x, vars, qualify) {
  const all = [...vars, ["gen_v", viewType(x)]];
  for (const [n, t] of all) mod.line(`var ${n}: ${typeText(t, types, qualify)}`);
  const nondets = [];
  const nd = (set) => {
    const n = `gen_n${String(nondets.length)}`;
    nondets.push(`nondet ${n} = ${set}.oneOf()`);
    return n;
  };
  const { arbitrary } = values(types, undefined, qualify, x.size);
  const conds = [];
  const assigned = all.map(([name, t]) => [
    name,
    arbitrary(
      t,
      nd,
      () => nd("Int"),
      (c) => conds.push(c),
    ),
  ]);
  mod.line(`action init = {`);
  for (const n of nondets) mod.line(`  ${n}`);
  const isView = assigned.find(([n]) => n === "gen_v")[1];
  mod.line(
    `  all { ${[`${x.isView}(${isView})`, ...conds, ...assigned.map(([n, v]) => `${n}' = ${v}`)].join(", ")} }`,
  );
  mod.line(`}`);
  mod.line(`action step = all { ${all.map(([n]) => `${n}' = ${n}`).join(", ")} }`);
  return {
    views: () => {
      const names = all.map(([n]) => n);
      const sets = names
        .map((n) => intsOf(types, all.find(([v]) => v === n)[1], n, qualify))
        .filter((e) => e !== null);
      const ints = sets.length === 0 ? "Set()" : sets.join(".union(") + ")".repeat(sets.length - 1);
      return `${values(types, ints, qualify).universe(viewType(x))}.filter(w => ${x.isView}(w))`;
    },
  };
}

const isUnit = (t) => t.kind === "tup" && t.fields.fields.length === 0;

/** The set of the integers in `e`, a value of type `t`, or null if it can have none. */
function intsOf(types, t0, e, qualify, depth = 0) {
  const d = t0.kind === "const" ? types.typedefs.get(t0.name) : undefined;
  const t = d === undefined ? t0 : { ...d.type, module: d.module };
  const a = `gen_i${String(depth)}`;
  const x = `gen_j${String(depth)}`;
  const inner = (tt, ee) => intsOf(types, tt, ee, qualify, depth + 1);
  const union = (parts) => {
    const ps = parts.filter((p) => p !== null);
    if (ps.length === 0) return null;
    return ps.slice(1).reduce((acc, p) => `${acc}.union(${p})`, ps[0]);
  };
  switch (t.kind) {
    case "bool":
      return null;
    case "int":
      return `Set(${e})`;
    case "rec":
      return union(t.fields.fields.map((f) => inner(f.fieldType, `${e}.${f.fieldName}`)));
    case "sum": {
      const q = qualify(t.module);
      const arms = t.fields.fields
        .map((f) => [f.fieldName, isUnit(f.fieldType) ? null : inner(f.fieldType, x)])
        .filter(([, i]) => i !== null);
      if (arms.length === 0) return null;
      const rest = arms.length < t.fields.fields.length ? " | _ => Set()" : "";
      return `match ${e} { ${arms.map(([n, i]) => `| ${q}${n}(${x}) => ${i}`).join(" ")}${rest} }`;
    }
    case "set": {
      const i = inner(t.elem, x);
      return i === null ? null : `${e}.fold(Set(), (${a}, ${x}) => ${a}.union(${i}))`;
    }
    case "list": {
      const i = inner(t.elem, x);
      return i === null ? null : `${e}.foldl(Set(), (${a}, ${x}) => ${a}.union(${i}))`;
    }
    case "fun": {
      const i = inner(t.res, `${e}.get(${x})`);
      const keys = inner(t.arg, x) === null ? null : `${e}.keys()`;
      return union([
        keys,
        i === null ? null : `${e}.keys().fold(Set(), (${a}, ${x}) => ${a}.union(${i}))`,
      ]);
    }
    default:
      throw new Error(`no integers of a ${t.kind}`);
  }
}

/**
 * A module of goals over `vars` ([name, type IR]) and the view `gen_v`. Each
 * goal is hypotheses, each about a view `w` (a function of its name), that
 * must hold of every view, and a conclusion. For Apalache, the variables
 * are picked arbitrarily (`arbitraryInit`), and a goal is a `val`: its
 * hypotheses of the views made of the picked integers imply its conclusion.
 * For Lean, the module is a library: a goal is a pure function of the
 * variables, and each hypothesis one of the variables and `w`, which the
 * Lean theorem (`leanProof`) assumes of every view.
 */
function goalModule(name, m, types, x, q, vars, lean) {
  const qualify = (module) => (q.has(module) ? `${q.get(module)}::` : "");
  const mod = new Module(name);
  imports(
    mod,
    m,
    x,
    [...q.entries()].map(([module, qq]) => [qq, module]),
  );
  const all = [...vars, ["gen_v", viewType(x)]];
  const viewText = typeText(viewType(x), types, qualify);
  const params = all.map(([n, t]) => `${n}: ${typeText(t, types, qualify)}`).join(", ");
  const views = lean ? undefined : arbitraryInit(mod, types, x, vars, qualify).views;
  if (lean) mod.line(`pure def gen_view(w: ${viewText}): bool = ${x.isView}(w)`);
  const goals = [];
  return {
    mod,
    /** `handler`, for Lean: the step the goal is about, `{ fn, arg }` (`arg` the index of its message), or `{ fn, pick: true }`. */
    goal(gname, hyps, concl, handler) {
      goals.push({ name: gname, hyps: hyps.length, handler });
      if (lean) {
        for (const [i, h] of hyps.entries())
          mod.line(`pure def ${gname}_h${String(i)}(${params}, w: ${viewText}): bool = ${h("w")}`);
        mod.line(`pure def ${gname}(${params}): bool = ${concl}`);
        return;
      }
      const assumed = hyps.map((h) => `${views()}.forall(w => ${h("w")})`);
      mod.line(
        `val ${gname} = ${assumed.length === 0 ? concl : `and { ${assumed.join(", ")} } implies (${concl})`}`,
      );
    },
    finish() {
      return {
        name,
        text: mod.text(),
        goals: goals.map((g) => g.name),
        lean: lean ? leanProof(name, all.length, goals, [...q.keys()]) : undefined,
      };
    },
  };
}

/**
 * The Lean file of a goal module's proofs: the module loaded as a library,
 * and for each goal a theorem, over `arity` arguments (the view last), that
 * the goal holds wherever the view is one and its hypotheses hold of every
 * view, proved by `parts_prove` (Parts.lean). Lemmas about each of the
 * `models` it reads, in proofs/<model>.lean, follow the definitions, then a
 * proof by hand, in proofs/<module>.lean, and a theorem it proves is not
 * generated. `QNT` stands for the module's file.
 */
function leanProof(name, arity, goals, models) {
  const read = (n) => {
    const f = join(spec, "proofs", `${n}.lean`);
    return existsSync(f) ? readFileSync(f, "utf8") : "";
  };
  // Lemmas about each model the module reads, then the module's own proofs.
  const lemmas = models.map(read).filter((t) => t !== "");
  const hand = read(name);
  const xs = Array.from({ length: arity }, (_, i) => `x${String(i)}`);
  const args = xs.join(" ");
  const lines = [
    "import Quint",
    "",
    readFileSync(join(spec, "Parts.lean"), "utf8"),
    `quint_library "QNT" (main := "${name}")`,
    "",
    `namespace ${name}`,
    "",
    `parts_simp_defs ${name}`,
    ...lemmas.flatMap((t) => ["", t]),
    ...(hand === "" ? [] : ["", hand]),
  ];
  for (const g of goals) {
    if (new RegExp(`^theorem ${g.name}_holds\\b`, "m").test(hand)) {
      lines.push("", `#print axioms ${g.name}_holds`);
      continue;
    }
    const hyps = Array.from(
      { length: g.hyps },
      (_, i) => `(∀ w, gen_view w = true → ${g.name}_h${String(i)} ${args} w = true) → `,
    ).join("");
    const v = xs.at(-1);
    const intro = `  intro ${args} hv${Array.from({ length: g.hyps }, (_, i) => ` h${String(i)}`).join("")}`;
    // A goal about a step: its result named and computed apart, before the goal is unfolded.
    const proof =
      g.handler === undefined
        ? [intro, `  parts_prove ${name} ${v}`]
        : [
            intro,
            `  parts_at_view ${v}`,
            `  simp only [${g.name}]`,
            ...(g.handler.pick
              ? [
                  "  simp only [Quint.Set.forall_eq_true, Quint.implies_eq_true]",
                  "  intro gen_p gen_hp gen_hc",
                ]
              : []),
            `  generalize gen_hr : ${g.handler.fn} x0 ${g.handler.pick ? "gen_p" : xs[g.handler.arg]} = gen_r`,
            `  parts_handler ${name} gen_hr`,
            `  all_goals parts_frame ${v}`,
            `  all_goals parts_finish ${name}`,
          ];
    lines.push(
      "",
      "set_option maxHeartbeats 10000000 in",
      `theorem ${g.name}_holds : ∀ ${args}, gen_view ${v} = true → ${hyps}${g.name} ${args} = true := by`,
      ...proof,
      "",
      `#print axioms ${g.name}_holds`,
    );
  }
  lines.push("", `end ${name}`, "");
  return lines.join("\n");
}

/** The Lean workspace Quint's Veil backend set up, and the environment to run its Lean in. */
function leanWorkspace() {
  const home = join(homedir(), ".quint", "veil");
  const ws = readdirSync(home)
    .filter((n) => n.startsWith("workspace-"))
    .map((n) => join(home, n))
    .at(-1);
  if (ws === undefined)
    throw new Error("no Lean workspace: run `quint verify --backend=veil` once");
  return {
    dir: ws,
    env: {
      ...process.env,
      PATH: `${join(home, "elan", "bin")}:${process.env.PATH ?? ""}`,
      ELAN_HOME: join(home, "elan"),
      QUINT_BIN: quint,
    },
  };
}

/** R: component `cName` refines its contract in abstraction `xName`. */
function refinement(m, types, cName, xName) {
  const c = m.components[cName];
  const x = m.abstractions[xName];
  const k = x.parts[cName];
  const ins = portsOf(m, cName, "to");
  const outs = portsOf(m, cName, "from");
  const asms = ins.map(({ link, port }) => {
    const a = m.links[link].assumes;
    if (a === undefined) throw new Error(`link ${link}: no assumption of what ${cName} reads`);
    return [port, a, m.assumptions[a]];
  });
  const q = new Map([
    [c.module, `C_${cName}`],
    [k.module, `A_${cName}`],
  ]);
  for (const [, a, am] of asms) q.set(am.module, `C_${a}`);
  const C = `C_${cName}`;
  const A = `A_${cName}`;
  const vars = [
    ["gen_s", types.inits.get(c.module)],
    ...asms.map(([port, , am]) => [`gen_e_${port}`, types.inits.get(am.module)]),
    ...asms.map(([port, , am]) => [
      `gen_m_${port}`,
      typeOfPort(types, am.module, `receive_${port}`),
    ]),
  ];
  // Apalache, within `size`, until the components' folds over lists are proved in Lean.
  const g = goalModule(`R_${cName}_${xName}`, m, types, x, q, vars, leanR);
  const env = (s, es) => [s, ...asms.map(([port]) => es[port] ?? `gen_e_${port}`)].join(", ");
  const inv = (w) => `${k.invariant}(${env("gen_s", {})}, ${w})`;
  /**
   * The contract, from `k0`, accepts the outputs `out` in turn, as view `v`
   * sees them. Written out where it is used: a helper of untyped parameters
   * would be polymorphic, which Quint's Lean embedding leaves out.
   */
  const accepts = (k0, out, v) => {
    let acc = `{ k: ${k0}, ok: true }`;
    for (const { link, port } of outs) {
      acc = `${out}.${port}.foldl(${acc}, (gen_a, gen_m) => ${x.links[link]}(gen_m, ${v}).foldl(gen_a, (gen_b, gen_x) => { k: ${A}::send_${port}(gen_b.k, gen_x), ok: gen_b.ok and ${A}::may_${port}(gen_b.k, gen_x) }))`;
    }
    return acc;
  };
  g.goal(
    "R_init",
    [],
    `${k.mapping}(${C}::init, gen_v) == ${A}::init and ${k.invariant}(${env(`${C}::init`, Object.fromEntries(asms.map(([port, a]) => [port, `C_${a}::init`])))}, gen_v)`,
  );
  const conclude = (r, es, k1) =>
    `{ val gen_k2 = ${accepts(`${k1}.k`, `${r}.out`, "gen_v")} ${k.invariant}(${env(`${r}.s`, es)}, gen_v) and ${k1}.ok and gen_k2.ok and gen_k2.k == ${k.mapping}(${r}.s, gen_v) }`;
  for (const [i, { link, port }] of ins.entries()) {
    const a = asms[i][1];
    g.goal(
      `R_${port}`,
      [inv],
      `{ val gen_m = gen_m_${port} C_${a}::accepts_${port}(gen_e_${port}, gen_m) implies (${C}::accepts_${port}(gen_s, gen_m) and { val gen_r = ${C}::receive_${port}(gen_s, gen_m) val gen_k1 = ${x.links[link]}(gen_m, gen_v).foldl({ k: ${k.mapping}(gen_s, gen_v), ok: true }, (gen_a, gen_x) => { k: ${A}::receive_${port}(gen_a.k, gen_x).s, ok: gen_a.ok }) ${conclude("gen_r", { [port]: `C_${a}::receive_${port}(gen_e_${port}, gen_m)` }, "gen_k1")} }) }`,
      { fn: `«${c.module}::receive_${port}»`, arg: 1 + asms.length + i },
    );
  }
  g.goal(
    "R_steps",
    [inv],
    `${C}::picks(gen_s).forall(gen_p => ${C}::can(gen_s, gen_p) implies { val gen_r = ${C}::step(gen_s, gen_p) ${conclude("gen_r", {}, `{ k: ${k.mapping}(gen_s, gen_v), ok: true }`)} })`,
    { fn: `«${c.module}::step»`, pick: true },
  );
  return g.finish();
}

/** M: an assumption's abstract counterpart follows it, and implies it. */
function assumptionMapping(m, types, aName, xName) {
  const a = m.assumptions[aName];
  const x = m.abstractions[xName];
  const ab = x.parts[aName];
  const [link, l] = entries(m.links).find(([, ll]) => ll.assumes === aName);
  const port = l.to.split(".")[1];
  const alpha = x.links[link];
  const q = new Map([
    [a.module, `C_${aName}`],
    [ab.module, `A_${aName}`],
  ]);
  const C = `C_${aName}`;
  const A = `A_${aName}`;
  const g = goalModule(
    `M_${aName}_${xName}`,
    m,
    types,
    x,
    q,
    [
      ["gen_e", types.inits.get(a.module)],
      ["gen_m", typeOfPort(types, a.module, `receive_${port}`)],
    ],
    true,
  );
  /** The abstract assumption reads `gen_m`'s abstraction to view `w` from `k`: where it ends, and whether it accepted each. */
  const follow = (k, w) =>
    `${alpha}(gen_m, ${w}).foldl({ k: ${k}, ok: true }, (gen_a, gen_x) => { k: ${A}::receive_${port}(gen_a.k, gen_x), ok: gen_a.ok and ${A}::accepts_${port}(gen_a.k, gen_x) })`;
  const inv = (w) => `${ab.invariant}(gen_e, ${w})`;
  g.goal(
    "M_init",
    [],
    `${ab.mapping}(${C}::init, gen_v) == ${A}::init and ${ab.invariant}(${C}::init, gen_v)`,
  );
  g.goal(
    "M_follows",
    [inv],
    `${C}::accepts_${port}(gen_e, gen_m) implies { val gen_e2 = ${C}::receive_${port}(gen_e, gen_m) val gen_r = ${follow(`${ab.mapping}(gen_e, gen_v)`, "gen_v")} ${ab.invariant}(gen_e2, gen_v) and gen_r.ok and gen_r.k == ${ab.mapping}(gen_e2, gen_v) }`,
  );
  g.goal(
    "M_implies",
    [inv, (w) => `${follow(`${ab.mapping}(gen_e, ${w})`, w)}.ok`],
    `${C}::accepts_${port}(gen_e, gen_m)`,
  );
  return g.finish();
}

/** O: an observer's abstract counterpart follows it, its invariants imply the concrete ones, and its pending predicates are the concrete ones. */
function observerMapping(m, types, oName, xName) {
  const o = m.observers[oName];
  const x = m.abstractions[xName];
  const ab = x.parts[oName];
  const q = new Map([
    [o.module, `C_${oName}`],
    [ab.module, `A_${oName}`],
  ]);
  const C = `C_${oName}`;
  const A = `A_${oName}`;
  const taps = entries(o.taps).flatMap(([link, events]) =>
    events.map((ev) => [link, `${ev}_${link}`]),
  );
  const g = goalModule(
    `O_${oName}_${xName}`,
    m,
    types,
    x,
    q,
    [
      ["gen_e", types.inits.get(o.module)],
      ...taps.map(([, fn]) => [`gen_m_${fn}`, typeOfPort(types, o.module, fn)]),
    ],
    true,
  );
  const inv = (w) => `${ab.invariant}(gen_e, ${w})`;
  const h = (e) => `${ab.mapping}(${e}, gen_v)`;
  g.goal("O_init", [], `${h(`${C}::init`)} == ${A}::init and ${ab.invariant}(${C}::init, gen_v)`);
  for (const [link, fn] of taps) {
    g.goal(
      `O_${fn}`,
      [inv],
      `{ val gen_m = gen_m_${fn} val gen_e2 = ${C}::${fn}(gen_e, gen_m) ${ab.invariant}(gen_e2, gen_v) and ${x.links[link]}(gen_m, gen_v).foldl(${h("gen_e")}, (gen_k, gen_x) => ${A}::${fn}(gen_k, gen_x)) == ${h("gen_e2")} }`,
    );
  }
  for (const p of o.invariants ?? [])
    g.goal(`O_${p}`, [inv], `${A}::${p}(${h("gen_e")}) implies ${C}::${p}(gen_e, gen_v)`);
  for (const p of o.progress ?? [])
    g.goal(`O_${p}`, [inv], `${A}::${p}(${h("gen_e")}) iff ${C}::${p}(gen_e, gen_v)`);
  return g.finish();
}

/**
 * The compositions the checks need, in abstraction `xName`: per link whose
 * assumption it covers, the contract sending into it.
 */
function compositionsOf(m, xName) {
  const x = m.abstractions[xName];
  const found = new Map();
  for (const [link, l] of entries(m.links)) {
    const aName = l.assumes;
    if (aName === undefined || x.parts[aName] === undefined) continue;
    const from = l.from?.split(".")[0];
    if (from === undefined || x.parts[from] === undefined) continue;
    const parts = [from];
    const key = parts.join("+");
    if (!found.has(key)) found.set(key, { key, parts, assumptions: [], observers: [] });
    found.get(key).assumptions.push({ link, aName });
  }
  // An observer: the parts sending into the links it taps, and those reading those it taps on reading.
  for (const [oName, o] of entries(m.observers)) {
    if (x.parts[oName] === undefined) continue;
    const parts = new Set();
    for (const [link, events] of entries(o.taps)) {
      const from = m.links[link].from?.split(".")[0];
      const to = m.links[link].to?.split(".")[0];
      if (from !== undefined && x.parts[from] !== undefined) parts.add(from);
      if (events.includes("read") && to !== undefined && x.parts[to] !== undefined) parts.add(to);
    }
    const sorted = [...parts].sort();
    const key = sorted.join("+");
    if (!found.has(key)) found.set(key, { key, parts: sorted, assumptions: [], observers: [] });
    found.get(key).observers.push(oName);
  }
  return [...found.values()];
}

/**
 * A and S on a composition of abstract parts, for TLC: the links between
 * them are queues; one into them from a part left out is a free source,
 * sending what the reader's abstract assumption accepts (any abstract
 * message, if it has none); one out of them to a part left out takes what
 * is sent, through the assumptions monitored on it.
 */
function composition(m, types, xName, comp) {
  const x = m.abstractions[xName];
  const inC = new Set(comp.parts);
  const q = new Map();
  for (const p of comp.parts) q.set(x.parts[p].module, `A_${p}`);
  // The abstract assumptions of the composition's readers: free sources, or monitored.
  const asmOf = (part, port) => {
    const a = entries(m.links).find(([, l]) => l.to === `${part}.${port}`)?.[1].assumes;
    return a !== undefined && x.parts[a] !== undefined ? a : undefined;
  };
  const links = entries(m.links).filter(([, l]) => {
    const f = l.from?.split(".")[0];
    const t = l.to?.split(".")[0];
    return inC.has(f) || inC.has(t);
  });
  const monitored = new Set(comp.assumptions.map((a) => a.link));
  const usedAsms = new Set();
  for (const [link, l] of links) {
    const [t, tp] = l.to?.split(".") ?? [];
    const f = l.from?.split(".")[0];
    const a = t === undefined ? undefined : asmOf(t, tp);
    if (a !== undefined && (monitored.has(link) || (inC.has(t) && !inC.has(f)))) usedAsms.add(a);
  }
  for (const a of usedAsms) q.set(x.parts[a].module, `A_${a}`);
  for (const o of comp.observers) q.set(x.parts[o].module, `A_${o}`);
  const qualify = (module) => (q.has(module) ? `${q.get(module)}::` : "");
  const { universe } = values(types, undefined, qualify);
  const name = `S_${xName}_${comp.parts.join("_")}`;
  /** What observers tapping `link` on `event` see of `msg`. */
  const tap = (link, event, msg, set) => {
    for (const o of comp.observers) {
      if (!(m.observers[o].taps[link] ?? []).includes(event)) continue;
      const cur = set[`gen_o_${o}`] ?? `gen_o_${o}`;
      set[`gen_o_${o}`] = `A_${o}::${event}_${link}(${cur}, ${msg})`;
    }
  };
  const mod = new Module(name);
  imports(
    mod,
    m,
    x,
    [...q.entries()].map(([module, qq]) => [qq, module]),
  );
  const typeOf = (part, fn) => typeOfPort(types, x.parts[part].module, fn);
  const vars = [];
  const variable = (n, t) => {
    vars.push(n);
    mod.line(`var ${n}: ${t}`);
  };
  for (const p of comp.parts)
    variable(`gen_k_${p}`, typeText(types.inits.get(x.parts[p].module), types, qualify));
  for (const a of usedAsms)
    variable(`gen_a_${a}`, typeText(types.inits.get(x.parts[a].module), types, qualify));
  const queues = links.filter(
    ([, l]) => inC.has(l.from?.split(".")[0]) && inC.has(l.to?.split(".")[0]),
  );
  for (const [link, l] of queues) {
    const [f, fp] = l.from.split(".");
    variable(`gen_q_${link}`, `List[${typeText(typeOf(f, `may_${fp}`), types, qualify)}]`);
  }
  for (const link of monitored) variable(`gen_broke_${link}`, "bool");
  for (const o of comp.observers)
    variable(`gen_o_${o}`, typeText(types.inits.get(x.parts[o].module), types, qualify));
  mod.line(`val vars = (${vars.join(", ")})`);
  const init = [
    ...comp.parts.map((p) => `gen_k_${p}' = A_${p}::init`),
    ...[...usedAsms].map((a) => `gen_a_${a}' = A_${a}::init`),
    ...queues.map(([link]) => `gen_q_${link}' = List()`),
    ...[...monitored].map((link) => `gen_broke_${link}' = false`),
    ...comp.observers.map((o) => `gen_o_${o}' = A_${o}::init`),
  ];
  mod.line(`action init = all { ${init.join(", ")} }`);
  const assign = (set) => `all { ${vars.map((v) => `${v}' = ${set[v] ?? v}`).join(", ")} }`;
  /** What sending `msg` on `part`'s output `port` changes, besides the sender. */
  const emit = (part, port, msg, set) => {
    const [link, l] = entries(m.links).find(([, ll]) => ll.from === `${part}.${port}`) ?? [];
    if (link === undefined) return;
    tap(link, "sent", msg, set);
    const [t, tp] = l.to?.split(".") ?? [];
    if (inC.has(t)) {
      set[`gen_q_${link}`] = `${set[`gen_q_${link}`] ?? `gen_q_${link}`}.append(${msg})`;
      return;
    }
    // A sink: the assumption monitored on it judges the message as it is sent.
    const a = monitored.has(link) ? asmOf(t, tp) : undefined;
    if (a !== undefined) {
      const e = set[`gen_a_${a}`] ?? `gen_a_${a}`;
      set[`gen_broke_${link}`] = `(gen_broke_${link} or not(A_${a}::accepts_${tp}(${e}, ${msg})))`;
      set[`gen_a_${a}`] = `A_${a}::receive_${tp}(${e}, ${msg})`;
    }
  };
  const actions = [];
  const fair = ["true"];
  const action = (n, body) => {
    mod.line(`action ${n} = ${body}`);
    actions.push(n);
  };
  for (const p of comp.parts) {
    const k = `gen_k_${p}`;
    const ins = portsOf(m, p, "to");
    const outs = portsOf(m, p, "from");
    /** The part reads `msg` on `port`. (A contract sends only by steps of its own: `R` checks its readings send nothing.) */
    const reads = (port, msg, set) => {
      set[k] = `A_${p}::receive_${port}(${k}, ${msg}).s`;
    };
    for (const { link, port } of ins) {
      const l = m.links[link];
      const from = l.from?.split(".")[0];
      const set = {};
      if (from !== undefined && inC.has(from)) {
        reads(port, `gen_q_${link}.head()`, set);
        tap(link, "read", `gen_q_${link}.head()`, set);
        set[`gen_q_${link}`] = `gen_q_${link}.tail()`;
        const a = monitored.has(link) ? asmOf(p, port) : undefined;
        if (a !== undefined) {
          set[`gen_broke_${link}`] =
            `(gen_broke_${link} or not(A_${a}::accepts_${port}(gen_a_${a}, gen_q_${link}.head())))`;
          set[`gen_a_${a}`] = `A_${a}::receive_${port}(gen_a_${a}, gen_q_${link}.head())`;
        }
        action(`read_${p}_${port}`, `all { gen_q_${link}.length() > 0, ${assign(set)} }`);
        fair.push(`weakFair(read_${p}_${port}, vars)`);
      } else {
        // A free source.
        const a = asmOf(p, port);
        const msgs = universe(typeOf(p, `receive_${port}`));
        reads(port, "gen_m", set);
        tap(link, "sent", "gen_m", set);
        tap(link, "read", "gen_m", set);
        if (a !== undefined) set[`gen_a_${a}`] = `A_${a}::receive_${port}(gen_a_${a}, gen_m)`;
        const guard = a === undefined ? "true" : `A_${a}::accepts_${port}(gen_a_${a}, gen_m)`;
        action(
          `free_${p}_${port}`,
          `{ nondet gen_m = ${msgs}.oneOf() all { ${guard}, ${assign(set)} } }`,
        );
      }
    }
    for (const { port } of outs) {
      const msgs = universe(typeOf(p, `may_${port}`));
      const set = { [k]: `A_${p}::send_${port}(${k}, gen_m)` };
      emit(p, port, "gen_m", set);
      const body = (extra) =>
        `{ nondet gen_m = ${msgs}.oneOf() all { A_${p}::may_${port}(${k}, gen_m)${extra}, ${assign(set)} } }`;
      action(`send_${p}_${port}`, body(""));
      mod.line(
        `action send_${p}_${port}_of(gen_l) = ${body(`, A_${p}::label_${port}(${k}, gen_m) == gen_l`)}`,
      );
      fair.push(`A_${p}::FAIR.forall(gen_l => weakFair(send_${p}_${port}_of(gen_l), vars))`);
    }
  }
  const finals = comp.parts.map((p) => `A_${p}::final(gen_k_${p})`).join(" and ");
  action("finished", `all { ${finals}, ${assign({})} }`);
  mod.line(`action step = any { ${actions.join(", ")} }`);
  mod.line(`temporal fairness = and { ${fair.join(", ")} }`);
  mod.line(`temporal noDeadEnd = always(enabled(step))`);
  // Every queue stays short: a contract that sends without bound makes the
  // composition infinite, which TLC would explore for ever. Checked first.
  mod.line(
    `val bounded = and { true, ${queues.map(([link]) => `gen_q_${link}.length() <= 6`).join(", ")} }`,
  );
  const checks = [{ name: `V:${comp.key}:bounded`, invariant: "bounded", gate: true }];
  for (const { link } of comp.assumptions) {
    mod.line(`val A_${link} = not(gen_broke_${link})`);
    checks.push({ name: `A:${link}`, invariant: `A_${link}` });
  }
  for (const o of comp.observers) {
    const ob = m.observers[o];
    const g = `gen_o_${o}`;
    mod.line(
      `val S_${o} = and { true, ${(ob.invariants ?? []).map((p) => `A_${o}::${p}(${g})`).join(", ")} }`,
    );
    checks.push({ name: `S:${o}`, invariant: `S_${o}` });
    if ((ob.progress ?? []).length > 0) {
      mod.line(
        `temporal progress_${o} = fairness implies and { true, ${ob.progress.map((p) => `A_${o}::${p}(${g}).leadsTo(not(A_${o}::${p}(${g})))`).join(", ")} }`,
      );
      checks.push({ name: `S:${o}:progress`, temporal: `progress_${o}` });
    }
    for (const w of ob.witnesses ?? []) {
      mod.line(`val W_${o}_${w} = A_${o}::${w}(${g})`);
      checks.push({ name: `W:${o}:${w}`, invariant: `W_${o}_${w}`, expect: "violation" });
    }
  }
  checks.push({ name: `V:${comp.key}:noDeadEnd`, temporal: "noDeadEnd" });
  if (comp.observers.some((o) => (m.observers[o].progress ?? []).length > 0)) {
    mod.line(`temporal fairnessSatisfiable = not(fairness)`);
    checks.push({
      name: `V:${comp.key}:fairness`,
      temporal: "fairnessSatisfiable",
      expect: "violation",
    });
  }
  return { name, text: mod.text(), goals: [], tlc: checks };
}

/** The type of a function's second parameter (the message), from the IR. */
function typeOfPort(types, module, fn) {
  const t = types.params?.get(`${module}::${fn}`);
  if (t === undefined) throw new Error(`no ${fn} in ${module}, with its message's type annotated`);
  return t;
}

// ---------------------------------------------------------------------------
// Running

function run(command, argv, cwd, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { cwd, env });
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => chunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output: Buffer.concat(chunks).toString("utf8") }));
  });
}

function apalache() {
  if (process.env.APALACHE !== undefined) return process.env.APALACHE;
  const home = join(homedir(), ".quint");
  const dist = readdirSync(home)
    .filter((n) => n.startsWith("apalache-dist-"))
    .sort()
    .at(-1);
  return join(home, dist, "apalache", "bin", "apalache-mc");
}

const m = JSON.parse(readFileSync(join(spec, "parts.json"), "utf8"));
const partModules = [
  ...new Set([
    ...Object.values(m.components).map((c) => c.module),
    ...Object.values(m.assumptions).map((a) => a.module),
    ...Object.values(m.observers ?? {}).map((o) => o.module),
    ...Object.values(m.abstractions).flatMap((x) => [
      x.module,
      ...Object.values(x.parts).map((p) => p.module),
    ]),
  ]),
];
const types = readTypes(partModules);
types.params = paramTypes(partModules);

/** The annotated type of each function's second parameter, by `module::name`. */
function paramTypes(modules) {
  const dir = mkdtempSync(join(tmpdir(), "dp-wasm-types-"));
  try {
    const out = new Map();
    for (const n of modules) {
      const run1 = spawnSync(
        quint,
        ["parse", join(spec, `${n}.qnt`), "--out", join(dir, "ir.json")],
        { encoding: "utf8" },
      );
      if (run1.status !== 0) throw new Error(`quint parse ${n}: ${run1.stdout}`);
      const ir = JSON.parse(readFileSync(join(dir, "ir.json"), "utf8"));
      const mod = ir.modules.find((x) => x.name === n);
      for (const d of mod.declarations) {
        const t = d.typeAnnotation;
        if (d.kind === "def" && t?.kind === "oper" && t.args.length >= 2)
          out.set(`${n}::${d.name}`, t.args[1]);
      }
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const modules = [];
for (const [xName, x] of entries(m.abstractions)) {
  for (const cName of Object.keys(m.components))
    if (x.parts[cName] !== undefined) modules.push(refinement(m, types, cName, xName));
  for (const aName of Object.keys(m.assumptions))
    if (x.parts[aName] !== undefined) modules.push(assumptionMapping(m, types, aName, xName));
  for (const oName of Object.keys(m.observers ?? {}))
    if (x.parts[oName] !== undefined) modules.push(observerMapping(m, types, oName, xName));
  for (const comp of compositionsOf(m, xName)) modules.push(composition(m, types, xName, comp));
}
const out = join(spec, "generated", "refine");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const mod of modules) {
  writeFileSync(join(out, `${mod.name}.qnt`), mod.text);
  if (mod.lean !== undefined)
    writeFileSync(
      join(out, `${mod.name}.lean`),
      mod.lean.replace("QNT", join(out, `${mod.name}.qnt`)),
    );
}

let failed = 0;
const tasks = [];
const work = mkdtempSync(join(tmpdir(), "dp-wasm-refine-"));
try {
  // In Lean: each module's file, in the workspace, each goal proved if its theorem rests on Lean's axioms only.
  const proofs = modules.filter((mod) => mod.lean !== undefined);
  const ws = proofs.length > 0 ? leanWorkspace() : undefined;
  for (const mod of proofs) {
    const goals = mod.goals.filter(
      (g) => only.length === 0 || only.some((o) => `${mod.name}:${g}`.startsWith(o)),
    );
    if (goals.length === 0) continue;
    tasks.push(async () => {
      const started = Date.now();
      const r = await run("lake", ["env", "lean", join(out, `${mod.name}.lean`)], ws.dir, ws.env);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      for (const g of goals) {
        const axioms = new RegExp(
          `'${mod.name}\\.${g}_holds' depends on axioms: \\[([^\\]]*)\\]`,
        ).exec(r.output);
        const ok =
          axioms !== null &&
          axioms[1]
            .split(",")
            .map((a) => a.trim())
            .every((a) => ["propext", "Classical.choice", "Quot.sound"].includes(a));
        console.log(
          `${ok ? "ok  " : "FAIL"} ${mod.name}:${g}: ${ok ? "proved" : "not proved"} (${seconds} s)`,
        );
        if (!ok) failed++;
      }
      if (/error:/.test(r.output)) console.log(r.output.slice(0, 6000));
    });
  }
  // Compile each module once, then check each of its goals in a run of its own.
  let port = 8860;
  for (const mod of modules.filter((mm) => mm.lean === undefined)) {
    const goals = mod.goals.filter(
      (g) => only.length === 0 || only.some((o) => `${mod.name}:${g}`.startsWith(o)),
    );
    if (goals.length === 0) continue;
    const compiled = await run(
      quint,
      [
        "compile",
        "--target=tlaplus",
        `${mod.name}.qnt`,
        `--main=${mod.name}`,
        "--init=init",
        `--invariant=${goals.join(",")}`,
        `--server-endpoint=localhost:${String(port++)}`,
      ],
      out,
    );
    const at = compiled.output.search(/^-+ MODULE \w+ -+$/m);
    if (compiled.code !== 0 || at < 0) {
      console.log(`FAIL ${mod.name}: it doesn't compile\n${compiled.output}`);
      failed++;
      continue;
    }
    for (const g of goals) {
      tasks.push(async () => {
        const dir = mkdtempSync(join(work, `${mod.name}-${g}-`));
        writeFileSync(join(dir, `${mod.name}.tla`), compiled.output.slice(at));
        const started = Date.now();
        const r = await run(
          apalache(),
          [
            "check",
            "--init=q_init",
            "--next=q_step",
            `--inv=${g}`,
            "--length=0",
            `--out-dir=${join(dir, "out")}`,
            `${mod.name}.tla`,
          ],
          dir,
        );
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        const result = /EXITCODE: OK/.test(r.output)
          ? "ok"
          : /violated/.test(r.output)
            ? "violation"
            : "error";
        console.log(
          `${result === "ok" ? "ok  " : "FAIL"} ${mod.name}:${g}: ${result} (${seconds} s)`,
        );
        if (result !== "ok") {
          failed++;
          const cex = readdirSync(join(dir, "out"), { recursive: true }).find((f) =>
            String(f).endsWith("violation1.tla"),
          );
          console.log(
            cex === undefined
              ? r.output.slice(-3000)
              : readFileSync(join(dir, "out", String(cex)), "utf8").split("InvariantViolation")[0],
          );
        }
      });
    }
  }
  const queue = [...tasks];
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let t = queue.shift(); t !== undefined; t = queue.shift()) await t();
    }),
  );
  // Then TLC's checks of the compositions, one at a time: TLC uses every core.
  for (const mod of modules) {
    let gated;
    for (const c of mod.tlc ?? []) {
      if (gated !== undefined) {
        console.log(`skip ${mod.name}:${c.name}: ${gated}`);
        continue;
      }
      if (!c.gate && only.length > 0 && !only.some((o) => `${mod.name}:${c.name}`.startsWith(o)))
        continue;
      if (c.gate && only.length > 0 && !only.some((o) => mod.name.startsWith(o.split(":")[0])))
        continue;
      const property =
        c.invariant !== undefined ? `--invariant=${c.invariant}` : `--temporal=${c.temporal}`;
      const started = Date.now();
      const r = await run(
        quint,
        [
          "verify",
          `${mod.name}.qnt`,
          `--main=${mod.name}`,
          "--backend=tlc",
          property,
          "--verbosity=3",
        ],
        out,
      );
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      const result = /^\[violation\]/m.test(r.output)
        ? "violation"
        : /^\[ok\]/m.test(r.output)
          ? "ok"
          : "error";
      const states = [...r.output.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1] ?? "?";
      const good = result === (c.expect ?? "ok");
      console.log(
        `${good ? "ok  " : "FAIL"} ${mod.name}:${c.name}: ${result} (${states} states, ${seconds} s)`,
      );
      if (!good) {
        failed++;
        // An error is told first, its trace after.
        const at = result === "error" ? r.output.search(/^Error:/m) : -1;
        console.log(at >= 0 ? r.output.slice(at, at + 4000) : r.output.slice(-4000));
        if (c.gate)
          gated = result === "violation" ? "a queue grows without bound" : "its gate check failed";
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (failed > 0) {
  console.log(`${String(failed)} failed`);
  process.exitCode = 1;
}
