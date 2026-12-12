// Checks the components' refinements, and the assumptions' mappings, of a
// manifest of concrete parts and their abstractions (see "Concrete and
// abstract" in docs/formal-verification.md), with Apalache: each goal one
// step from every state of the types within bounds, where the part's
// invariants hold of every view. Generates a module per check into
// generated/refine/, compiles it once, and runs its goals in parallel.
//
//     node spec/parts.mjs [--jobs=N] [goal name prefix...]
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
 * Builds Quint expressions of a type's values within bounds: `ints`, the
 * integers to range over (ids, counters); lists and sets of up to two
 * elements; maps from integers, over any subset of `ints`. `qualify(module)`
 * is the prefix of a name defined in `module`, where it is imported.
 */
function values(types, ints, qualify) {
  const resolve = (t) => {
    if (t.kind !== "const") return t;
    const d = types.typedefs.get(t.name);
    if (d === undefined) throw new Error(`no type ${t.name}`);
    return { ...d.type, module: d.module };
  };
  const unit = (t) => t.kind === "tup" && t.fields.fields.length === 0;
  const intSet = `Set(${ints.join(", ")})`;
  /** Every value: a set expression. */
  const universe = (t0) => {
    const t = resolve(t0);
    switch (t.kind) {
      case "bool":
        return "Set(false, true)";
      case "int":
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
          unit(f.fieldType)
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
      default:
        throw new Error(`no universe of a ${t.kind}`);
    }
  };
  /** An arbitrary value: an expression over nondets added through `nd`. */
  const arbitrary = (t0, nd) => {
    const t = resolve(t0);
    switch (t.kind) {
      case "bool":
      case "int":
        return nd(universe(t));
      case "rec":
        return `{ ${t.fields.fields.map((f) => `${f.fieldName}: ${arbitrary(f.fieldType, nd)}`).join(", ")} }`;
      case "sum": {
        const q = qualify(t.module);
        return nd(
          `Set(${t.fields.fields.map((f) => (unit(f.fieldType) ? `${q}${f.fieldName}` : `${q}${f.fieldName}(${arbitrary(f.fieldType, nd)})`)).join(", ")})`,
        );
      }
      case "set":
        return nd(`${universe(t.elem)}.powerset()`);
      case "list": {
        const a = arbitrary(t.elem, nd);
        const b = arbitrary(t.elem, nd);
        return nd(`Set(List(), List(${a}), List(${a}, ${b}))`);
      }
      case "fun": {
        if (resolve(t.arg).kind !== "int") throw new Error("a map not from integers");
        const present = ints.map(() => nd("Set(false, true)"));
        const vals = ints.map(() => arbitrary(t.res, nd));
        const has = ints.map((k, i) => `(gen_k == ${String(k)} and ${present[i]})`).join(" or ");
        const at = ints.reduceRight(
          (acc, k, i) =>
            acc === null ? vals[i] : `if (gen_k == ${String(k)}) ${vals[i]} else ${acc}`,
          null,
        );
        return `${intSet}.filter(gen_k => ${has}).mapBy(gen_k => ${at})`;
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

/** The bounds, the view, and an `init` of arbitrary values for `vars`, [name, type IR, qualifier]. */
function arbitraryInit(mod, types, x, vars, qualify) {
  const ints = [-1, ...Array.from({ length: x.ids ?? 2 }, (_, i) => i)];
  const ids = ints.filter((i) => i >= 0);
  mod.line(`pure val IDS = Set(${ids.join(", ")})`);
  const nondets = [];
  const nd = (set) => {
    const n = `gen_n${String(nondets.length)}`;
    nondets.push(`nondet ${n} = ${set}.oneOf()`);
    return n;
  };
  const { arbitrary } = values(types, ints, qualify);
  const assigned = vars.map(([name, t]) => [name, arbitrary(t, nd)]);
  mod.line(`action init = {`);
  for (const n of nondets) mod.line(`  ${n}`);
  mod.line(`  nondet gen_v0 = IDS.oneOf()`);
  mod.line(
    `  all { ${[...assigned.map(([n, v]) => `${n}' = ${v}`), "gen_v' = gen_v0"].join(", ")} }`,
  );
  mod.line(`}`);
  mod.line(
    `action step = all { ${[...vars.map(([n]) => `${n}' = ${n}`), "gen_v' = gen_v"].join(", ")} }`,
  );
  return { ints, universe: values(types, ints, qualify).universe };
}

/** R: component `cName` refines its contract in abstraction `xName`. */
function refinement(m, types, cName, xName) {
  const c = m.components[cName];
  const x = m.abstractions[xName];
  const k = x.parts[cName];
  const ins = portsOf(m, cName, "to");
  const outs = portsOf(m, cName, "from");
  const asms = ins.map(({ port }) => [port, c.assumes[port], m.assumptions[c.assumes[port]]]);
  const q = new Map([
    [c.module, `C_${cName}`],
    [k.module, `A_${cName}`],
  ]);
  for (const [, a, am] of asms) q.set(am.module, `C_${a}`);
  const qualify = (module) => (q.has(module) ? `${q.get(module)}::` : "");
  const name = `R_${cName}_${xName}`;
  const mod = new Module(name);
  imports(
    mod,
    m,
    x,
    [...q.entries()].map(([module, qq]) => [qq, module]),
  );
  const C = `C_${cName}`;
  const A = `A_${cName}`;
  const vars = [
    ["gen_s", types.inits.get(c.module)],
    ...asms.map(([port, , am]) => [`gen_e_${port}`, types.inits.get(am.module)]),
  ];
  for (const [n, t] of vars) mod.line(`var ${n}: ${typeText(t, types, qualify)}`);
  mod.line(`var gen_v: ${x.view}`);
  const { universe } = arbitraryInit(mod, types, x, vars, qualify);
  const env = (s, es) => [s, ...asms.map(([port]) => es[port] ?? `gen_e_${port}`)].join(", ");
  mod.line(`/** The invariant of every view. */`);
  mod.line(
    `pure def gen_inv_all(${["s", ...asms.map(([port]) => `e_${port}`)].join(", ")}) = IDS.forall(w => ${k.invariant}(${["s", ...asms.map(([port]) => `e_${port}`)].join(", ")}, w))`,
  );
  // The contract reads `m`'s abstraction, and accepts the outputs' in turn.
  mod.line(`pure def gen_accepts(k0, out, v) = {`);
  let acc = "{ k: k0, ok: true }";
  for (const { link, port } of outs) {
    acc = `out.${port}.foldl(${acc}, (gen_a, gen_m) => ${x.links[link]}(gen_m, v).foldl(gen_a, (gen_b, gen_x) => { k: ${A}::send_${port}(gen_b.k, gen_x), ok: gen_b.ok and ${A}::may_${port}(gen_b.k, gen_x) }))`;
  }
  mod.line(`  ${acc}`);
  mod.line(`}`);
  const goals = [];
  const check = (gname, text) => {
    mod.line(`val ${gname} = ${text}`);
    goals.push(gname);
  };
  check(
    "R_init",
    `${k.mapping}(${C}::init, gen_v) == ${A}::init and ${k.invariant}(${env(`${C}::init`, Object.fromEntries(asms.map(([port, a]) => [port, `C_${a}::init`])))}, gen_v)`,
  );
  const conclude = (r, es, k1) =>
    `{ val gen_k2 = gen_accepts(${k1}.k, ${r}.out, gen_v) ${k.invariant}(${env(`${r}.s`, es)}, gen_v) and ${k1}.ok and gen_k2.ok and gen_k2.k == ${k.mapping}(${r}.s, gen_v) }`;
  for (const [i, { link, port }] of ins.entries()) {
    const a = asms[i][1];
    const ctype = typeOfPort(types, m.assumptions[a].module, `receive_${port}`);
    check(
      `R_${port}`,
      `gen_inv_all(${env("gen_s", {})}) implies ${universe(ctype)}.forall(gen_m => C_${a}::accepts_${port}(gen_e_${port}, gen_m) implies (${C}::accepts_${port}(gen_s, gen_m) and { val gen_r = ${C}::receive_${port}(gen_s, gen_m) val gen_k1 = ${x.links[link]}(gen_m, gen_v).foldl({ k: ${k.mapping}(gen_s, gen_v), ok: true }, (gen_a, gen_x) => { k: ${A}::receive_${port}(gen_a.k, gen_x).s, ok: gen_a.ok }) ${conclude("gen_r", { [port]: `C_${a}::receive_${port}(gen_e_${port}, gen_m)` }, "gen_k1")} }))`,
    );
  }
  check(
    "R_steps",
    `gen_inv_all(${env("gen_s", {})}) implies ${C}::picks(gen_s).forall(gen_p => ${C}::can(gen_s, gen_p) implies { val gen_r = ${C}::step(gen_s, gen_p) ${conclude("gen_r", {}, `{ k: ${k.mapping}(gen_s, gen_v), ok: true }`)} })`,
  );
  return { name, text: mod.text(), goals };
}

/** M: an assumption's abstract counterpart follows it, and implies it. */
function assumptionMapping(m, types, aName, xName) {
  const a = m.assumptions[aName];
  const x = m.abstractions[xName];
  const ab = x.parts[aName];
  const [cName, c] = entries(m.components).find(([, cc]) =>
    Object.values(cc.assumes).includes(aName),
  );
  const port = Object.entries(c.assumes).find(([, v]) => v === aName)[0];
  const link = portsOf(m, cName, "to").find((p) => p.port === port).link;
  const alpha = x.links[link];
  const q = new Map([
    [a.module, `C_${aName}`],
    [ab.module, `A_${aName}`],
  ]);
  const qualify = (module) => (q.has(module) ? `${q.get(module)}::` : "");
  const name = `M_${aName}_${xName}`;
  const mod = new Module(name);
  imports(
    mod,
    m,
    x,
    [...q.entries()].map(([module, qq]) => [qq, module]),
  );
  const C = `C_${aName}`;
  const A = `A_${aName}`;
  mod.line(`var gen_e: ${typeText(types.inits.get(a.module), types, qualify)}`);
  mod.line(`var gen_v: ${x.view}`);
  const { universe } = arbitraryInit(
    mod,
    types,
    x,
    [["gen_e", types.inits.get(a.module)]],
    qualify,
  );
  const msgs = universe(typeOfPort(types, a.module, `receive_${port}`));
  const goals = [];
  const check = (gname, text) => {
    mod.line(`val ${gname} = ${text}`);
    goals.push(gname);
  };
  const all = `IDS.forall(w => ${ab.invariant}(gen_e, w))`;
  check(
    "M_init",
    `${ab.mapping}(${C}::init, gen_v) == ${A}::init and ${ab.invariant}(${C}::init, gen_v)`,
  );
  check(
    "M_follows",
    `${all} implies ${msgs}.forall(gen_m => ${C}::accepts_${port}(gen_e, gen_m) implies { val gen_e2 = ${C}::receive_${port}(gen_e, gen_m) val gen_xs = ${alpha}(gen_m, gen_v) ${ab.invariant}(gen_e2, gen_v) and (if (gen_xs.length() == 0) ${ab.mapping}(gen_e2, gen_v) == ${ab.mapping}(gen_e, gen_v) else (${A}::accepts_${port}(${ab.mapping}(gen_e, gen_v), gen_xs[0]) and ${A}::receive_${port}(${ab.mapping}(gen_e, gen_v), gen_xs[0]) == ${ab.mapping}(gen_e2, gen_v))) })`,
  );
  check(
    "M_implies",
    `${all} implies ${msgs}.forall(gen_m => IDS.forall(w => ${alpha}(gen_m, w).length() == 0 or ${A}::accepts_${port}(${ab.mapping}(gen_e, w), ${alpha}(gen_m, w)[0])) implies ${C}::accepts_${port}(gen_e, gen_m))`,
  );
  return { name, text: mod.text(), goals };
}

/** The type of a function's second parameter (the message), from the IR. */
function typeOfPort(types, module, fn) {
  const t = types.params?.get(`${module}::${fn}`);
  if (t === undefined) throw new Error(`no ${fn} in ${module}, with its message's type annotated`);
  return t;
}

// ---------------------------------------------------------------------------
// Running

function run(command, argv, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { cwd });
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
}
const out = join(spec, "generated", "refine");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const mod of modules) writeFileSync(join(out, `${mod.name}.qnt`), mod.text);

let failed = 0;
const tasks = [];
const work = mkdtempSync(join(tmpdir(), "dp-wasm-refine-"));
try {
  // Compile each module once, then check each of its goals in a run of its own.
  let port = 8860;
  for (const mod of modules) {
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
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (failed > 0) {
  console.log(`${String(failed)} failed`);
  process.exitCode = 1;
}
