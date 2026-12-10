// Derives the obligations of verifying the system by parts (see "Verifying
// the system by parts" in docs/formal-verification.md) from a manifest
// (system.json): it checks that the manifest covers the system, generates
// a Quint module per obligation into generated/parts/, and lists the checks
// that TLC must run on them.
//
// A manifest declares:
// - components: state machines as the code has them, with their ports, the
//   events they take by themselves, the contracts they refine and the
//   environment assumption on each input port;
// - contracts: what their neighbours may rely on, over their ports: what
//   they may send, and their progress, declared once as fair steps (each
//   with when it is pending, and the messages that take it); a contract that
//   no component refines is an outside assumption (`outside: true`);
// - assumptions: safety monitors of a component's input port;
// - links: from a contract's output port to another's input port;
// - observers: the system's properties, as monitors of links, with their
//   invariants and progress (pending steps), and witnesses.
//
// Expressions are Quint templates: $s is the part's state, $m a message, $e
// an event, $k a fair step, $a (in a component's witnesses) its contract.
//
// Obligations, per instance (see the document's table):
// - for each component and contract: R (it sends only what the contract
//   allows, reads every message its assumption allows, and the contract's
//   fair steps are enabled while pending), L (its local properties), P
//   (under its own fairness, each fair step of the contract is taken), V (no
//   dead ends, fairness satisfiable) and its witnesses;
// - for the contracts composed: A (each assumption holds of what its
//   component's contract reads), S (the observers' invariants; under the
//   contracts' fairness, the observers' progress), V and witnesses.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const spec = import.meta.dirname;
const root = join(spec, "..");

const KEYS = {
  manifest: [
    "constants",
    "instances",
    "modules",
    "unmodelled",
    "components",
    "contracts",
    "assumptions",
    "links",
    "observers",
    "expect",
  ],
  component: [
    "module",
    "code",
    "state",
    "init",
    "running",
    "final",
    "result",
    "events",
    "in",
    "out",
    "assumes",
    "contracts",
    "properties",
  ],
  contract: ["module", "outside", "state", "init", "final", "in", "out", "progress"],
  assumption: ["module", "state", "init", "final", "type", "may", "sent", "universe", "close"],
  observer: ["module", "state", "init", "taps", "invariants", "progress", "witnesses"],
  componentIn: ["type", "receive", "close"],
  componentOut: ["type", "field"],
  contractIn: ["type", "receive", "close", "while"],
  contractOut: ["type", "may", "sent", "universe", "close"],
};

/** Substitutes the template's variables, each parenthesized. */
function sub(template, vars) {
  return template.replace(/\$([a-z])/g, (whole, name) => {
    if (!(name in vars)) throw new Error(`${template}: no $${name} here`);
    return `(${vars[name]})`;
  });
}

const entries = (object) => Object.entries(object ?? {});

// ---------------------------------------------------------------------------
// Coverage

/** The manifest's errors: what it fails to cover, or declares inconsistently. */
export function checkManifest(m, { coverage = true } = {}) {
  const errors = [];
  const keys = (what, object, allowed) => {
    for (const key of Object.keys(object ?? {})) {
      if (!allowed.includes(key)) errors.push(`${what}: unknown key ${key}`);
    }
  };
  keys("manifest", m, KEYS.manifest);
  const contracts = m.contracts ?? {};
  const components = m.components ?? {};
  const refined = new Map();
  for (const [name, c] of entries(components)) {
    keys(`component ${name}`, c, KEYS.component);
    for (const [port, p] of entries(c.in)) keys(`${name}.${port}`, p, KEYS.componentIn);
    for (const [port, p] of entries(c.out)) keys(`${name}.${port}`, p, KEYS.componentOut);
    if ((c.contracts ?? []).length === 0) errors.push(`component ${name}: refines no contract`);
    for (const [port, p] of entries(c.in)) {
      const assumption = c.assumes?.[port];
      if (assumption === undefined) {
        errors.push(`${name}.${port}: no environment assumption`);
        continue;
      }
      const a = m.assumptions?.[assumption];
      if (a === undefined) errors.push(`${name}.${port}: no assumption ${assumption}`);
      else {
        if (a.type !== p.type) errors.push(`${name}.${port}: ${assumption} is of ${a.type}`);
        if (a.close !== undefined && p.close === undefined) {
          errors.push(`${name}.${port}: ${assumption} may close it, and it doesn't read the close`);
        }
      }
    }
    for (const port of Object.keys(c.assumes ?? {})) {
      if (c.in?.[port] === undefined) errors.push(`${name}: assumes of no port ${port}`);
    }
    for (const contract of c.contracts ?? []) {
      const k = contracts[contract];
      if (k === undefined) {
        errors.push(`component ${name}: no contract ${contract}`);
        continue;
      }
      refined.set(contract, name);
      for (const dir of ["in", "out"]) {
        for (const [port, p] of entries(k[dir])) {
          if (c[dir]?.[port]?.type !== p.type) {
            errors.push(`contract ${contract}: ${dir} port ${port} isn't ${name}'s, of ${p.type}`);
          }
        }
      }
    }
  }
  for (const [name, k] of entries(contracts)) {
    keys(`contract ${name}`, k, KEYS.contract);
    for (const [port, p] of entries(k.in)) keys(`${name}.${port}`, p, KEYS.contractIn);
    for (const [port, p] of entries(k.out)) keys(`${name}.${port}`, p, KEYS.contractOut);
    if (refined.has(name) === (k.outside === true)) {
      errors.push(
        `contract ${name}: ${refined.has(name) ? "refined, yet declared outside" : "no component refines it, and it isn't declared outside"}`,
      );
    }
    for (const port of Object.keys(k.progress?.answers ?? {})) {
      if (k.out?.[port] === undefined) errors.push(`contract ${name}: answers on no port ${port}`);
    }
    // R feeds a refined contract its component's reads and sends: it checks
    // no guard on reading, and components close no port.
    if (refined.has(name)) {
      for (const [port, p] of entries(k.in)) {
        if (p.while !== undefined) errors.push(`contract ${name}: R can't check ${port}'s while`);
      }
      for (const [port, p] of entries(k.out)) {
        if (p.close !== undefined) errors.push(`contract ${name}: R can't check closing ${port}`);
      }
    }
  }
  const used = new Set(Object.values(components).flatMap((c) => Object.values(c.assumes ?? {})));
  for (const [name, a] of entries(m.assumptions)) {
    keys(`assumption ${name}`, a, KEYS.assumption);
    if (!used.has(name)) errors.push(`assumption ${name}: no component assumes it`);
  }
  // Every port of every contract is linked, once, to a port of its type.
  const linked = new Map();
  for (const [name, l] of entries(m.links)) {
    for (const [end, dir] of [
      ["from", "out"],
      ["to", "in"],
    ]) {
      const [part, port] = (l[end] ?? "").split(".");
      const p = contracts[part]?.[dir]?.[port];
      if (p === undefined) errors.push(`link ${name}: ${l[end]} is no ${dir} port of a contract`);
      const key = `${part}.${dir}.${port}`;
      if (linked.has(key))
        errors.push(`link ${name}: ${l[end]} is linked by ${linked.get(key)} too`);
      linked.set(key, name);
    }
    const from = l.from.split(".");
    const to = l.to.split(".");
    if (contracts[from[0]]?.out?.[from[1]]?.type !== contracts[to[0]]?.in?.[to[1]]?.type) {
      errors.push(`link ${name}: its ends' types differ`);
    }
  }
  for (const [name, k] of entries(contracts)) {
    for (const dir of ["in", "out"]) {
      for (const port of Object.keys(k[dir] ?? {})) {
        if (!linked.has(`${name}.${dir}.${port}`))
          errors.push(`contract ${name}: ${dir} port ${port} isn't linked`);
      }
    }
  }
  for (const [name, o] of entries(m.observers)) {
    keys(`observer ${name}`, o, KEYS.observer);
    for (const link of Object.keys(o.taps ?? {})) {
      if (m.links?.[link] === undefined) errors.push(`observer ${name}: taps no link ${link}`);
    }
  }
  if (!coverage) return errors;

  // Every module is a part's, or listed.
  const modules = new Set([
    ...(m.modules?.vocabulary ?? []),
    ...(m.modules?.legacy ?? []),
    ...(m.modules?.method ?? []),
  ]);
  for (const part of [
    ...Object.values(components),
    ...Object.values(contracts),
    ...Object.values(m.assumptions ?? {}),
    ...Object.values(m.observers ?? {}),
  ]) {
    modules.add(part.module);
  }
  for (const c of Object.values(components)) {
    if (c.properties?.module !== undefined) modules.add(c.properties.module);
  }
  const files = readdirSync(spec)
    .filter((n) => n.endsWith(".qnt"))
    .map((n) => basename(n, ".qnt"));
  for (const file of files) {
    if (!modules.has(file)) errors.push(`spec/${file}.qnt: in no part, nor listed in modules`);
  }
  for (const module of modules) {
    if (!files.includes(module)) errors.push(`module ${module}: no spec/${module}.qnt`);
  }

  // Every state machine of the code is a component, or listed as unmodelled.
  const classes = stateMachines();
  const modelled = new Set(Object.values(components).map((c) => c.code));
  for (const name of classes) {
    if (!modelled.has(name) && !(m.unmodelled ?? []).includes(name)) {
      errors.push(
        `state machine ${name}: no component models it, and it isn't listed as unmodelled`,
      );
    }
  }
  for (const name of [...modelled, ...(m.unmodelled ?? [])]) {
    if (!classes.includes(name)) errors.push(`state machine ${name}: not in the code`);
  }
  return errors;
}

/** The classes of the code that implement a state machine (`Core` in mailbox.ts). */
function stateMachines() {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) {
        const text = readFileSync(path, "utf8");
        for (const match of text.matchAll(
          /class (\w+)(?:<[^>]*>)? implements (?:Core|StateMachine)</g,
        )) {
          found.push(match[1]);
        }
      }
    }
  };
  for (const pkg of readdirSync(join(root, "packages"))) {
    try {
      walk(join(root, "packages", pkg, "src"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Generation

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
    const parts = this.vars.map((v) => `${v}' = ${v in set ? set[v] : v}`);
    return `all {\n      ${parts.join(",\n      ")},\n    }`;
  }
  text() {
    return [...this.lines, "}", ""].join("\n");
  }
}

const linkType = (type) => `{ q: List[${type}], closed: bool, closeRead: bool }`;
const LINK_INIT = "{ q: List(), closed: false, closeRead: false }";

/** Helpers to run contract `k`'s monitor of out port `port`, named `prefix_port_ok` and `_sent`. */
function monitorHelpers(mod, prefix, k, port) {
  const p = k.out[port];
  const may = sub(p.may, { s: "acc.s", m: "m" });
  const sent = sub(p.sent, { s: "acc.s", m: "m" });
  const sentX = sub(p.sent, { s: "x", m: "m" });
  mod.line(`pure def ${prefix}_${port}_ok(s: ${k.state}, outs: List[${p.type}]): bool =`);
  mod.line(
    `  outs.foldl({ s: s, ok: true }, (acc, m) => { s: ${sent}, ok: acc.ok and ${may} }).ok`,
  );
  mod.line(`pure def ${prefix}_${port}_sent(s: ${k.state}, outs: List[${p.type}]): ${k.state} =`);
  mod.line(`  outs.foldl(s, (x, m) => ${sentX})`);
}

/** The fair steps of contract `k` (state `s`) are enabled while pending, by messages it may send. */
function wellFormed(k, s) {
  const pr = k.progress;
  const ports = Object.keys(pr.answers);
  const some = ports.map((q) => `${sub(pr.answers[q], { s, k: "k" })} != Set()`).join(" or ");
  const legal = ports
    .map(
      (q) =>
        `${sub(pr.answers[q], { s, k: "k" })}.forall(m => ${sub(k.out[q].may, { s, m: "m" })})`,
    )
    .join(" and ");
  return `${pr.steps}.forall(k => ${sub(pr.pending, { s, k: "k" })} implies ((${some}) and ${legal}))`;
}

/** The module of component `cName`'s obligations toward contract `aName`, and its checks. */
function componentModule(m, cName, aName) {
  const c = m.components[cName];
  const k = m.contracts[aName];
  const name = `R_${cName}_${aName}`;
  const assumptions = Object.entries(c.assumes).map(([port, a]) => [port, m.assumptions[a]]);
  const imports = new Set([
    ...(m.modules?.vocabulary ?? []),
    c.module,
    k.module,
    ...assumptions.map(([, a]) => a.module),
    ...(c.properties?.module === undefined ? [] : [c.properties.module]),
  ]);
  const mod = new Module(name, imports);
  for (const [constant, type] of entries(m.constants)) mod.line(`const ${constant}: ${type}`);
  mod.line();
  mod.variable("c", c.state);
  mod.variable("a", k.state);
  for (const [port, a] of assumptions) {
    mod.variable(`e_${port}`, a.state);
    mod.variable(`l_${port}`, linkType(c.in[port].type));
  }
  mod.variable("broke", "bool");
  mod.line(`val vars = (${mod.vars.join(", ")})`);
  mod.line();
  mod.line(
    `action init = ${mod.assign({
      c: c.init,
      a: k.init,
      broke: "false",
      ...Object.fromEntries(
        assumptions.flatMap(([port, a]) => [
          [`e_${port}`, a.init],
          [`l_${port}`, LINK_INIT],
        ]),
      ),
    })}`,
  );
  for (const port of Object.keys(k.out ?? {})) monitorHelpers(mod, "a", k, port);
  const actions = [];

  // The environment: anything its assumption allows, at any step.
  for (const [port, a] of assumptions) {
    const l = `l_${port}`;
    mod.line(`action env_${port}_send = all {`);
    mod.line(`  not(${l}.closed),`);
    mod.line(
      `  nondet m = ${a.universe}.filter(m => ${sub(a.may, { s: `e_${port}`, m: "m" })}).oneOf()`,
    );
    mod.line(
      `  ${mod.assign({ [`e_${port}`]: sub(a.sent, { s: `e_${port}`, m: "m" }), [l]: `{ ...${l}, q: ${l}.q.append(m) }` })},`,
    );
    mod.line(`}`);
    actions.push(`env_${port}_send`);
    if (a.close !== undefined) {
      mod.line(
        `action env_${port}_close = all { not(${l}.closed), ${mod.assign({ [`e_${port}`]: sub(a.close, { s: `e_${port}` }), [l]: `{ ...${l}, closed: true }` })} }`,
      );
      actions.push(`env_${port}_close`);
    }
  }

  // The component: each step feeds the contract's monitor what it read and sent.
  const running = sub(c.running, { s: "c" });
  const outs = (r, a1) => {
    let state = a1;
    const ok = [];
    for (const port of Object.keys(k.out ?? {})) {
      ok.push(`a_${port}_ok(${state}, ${r}.${c.out[port].field})`);
      state = `a_${port}_sent(${state}, ${r}.${c.out[port].field})`;
    }
    return { a: state, broke: ok.length === 0 ? "broke" : `(broke or not(${ok.join(" and ")}))` };
  };
  for (const [port, p] of entries(c.in)) {
    const l = `l_${port}`;
    const kin = k.in?.[port];
    const a1 = kin === undefined ? "a" : sub(kin.receive, { s: "a", m: "m" });
    const o = outs("r", "a1");
    mod.line(`action c_${port}_read = all {`);
    mod.line(`  ${running},`);
    mod.line(`  ${l}.q.length() > 0,`);
    mod.line(`  val m = ${l}.q.head()`);
    mod.line(`  val r = ${sub(p.receive, { s: "c", m: "m" })}`);
    mod.line(`  val a1 = ${a1}`);
    mod.line(
      `  ${mod.assign({ c: `r.${c.result}`, a: o.a, broke: o.broke, [l]: `{ ...${l}, q: ${l}.q.tail() }` })},`,
    );
    mod.line(`}`);
    actions.push(`c_${port}_read`);
    if (p.close !== undefined) {
      const a1c = kin?.close === undefined ? "a" : sub(kin.close, { s: "a" });
      mod.line(`action c_${port}_close = all {`);
      mod.line(`  ${running},`);
      mod.line(`  ${l}.closed,`);
      mod.line(`  ${l}.q.length() == 0,`);
      mod.line(`  not(${l}.closeRead),`);
      mod.line(`  val r = ${sub(p.close, { s: "c" })}`);
      mod.line(`  val a1 = ${a1c}`);
      mod.line(
        `  ${mod.assign({ c: `r.${c.result}`, a: o.a, broke: o.broke, [l]: `{ ...${l}, closeRead: true }` })},`,
      );
      mod.line(`}`);
      actions.push(`c_${port}_close`);
    }
  }
  if (c.events !== undefined) {
    const o = outs("r", "a");
    mod.line(`action c_event_of(e) = all {`);
    mod.line(`  ${running},`);
    mod.line(`  nondet r = ${sub(c.events.step, { s: "c", e: "e" })}.oneOf()`);
    mod.line(`  ${mod.assign({ c: `r.${c.result}`, a: o.a, broke: o.broke })},`);
    mod.line(`}`);
    mod.line(`action c_event = { nondet e = ${c.events.all}.oneOf() c_event_of(e) }`);
    actions.push("c_event");
  }
  const finals = [
    sub(c.final, { s: "c" }),
    ...assumptions.map(([port, a]) => sub(a.final, { s: `e_${port}` })),
  ];
  mod.line(`/** Every part may stop here: nothing more happens. */`);
  mod.line(`action finished = all { ${finals.join(", ")}, ${mod.assign({})} }`);
  actions.push("finished");
  mod.line(`action step = any { ${actions.join(", ")} }`);
  mod.line();

  // R
  const accepts = Object.keys(c.in ?? {}).map((port) => {
    const l = `l_${port}`;
    return `((${l}.q.length() > 0 or (${l}.closed and not(${l}.closeRead))) implies ${running})`;
  });
  const r = ["not(broke)", ...accepts];
  if (k.progress !== undefined) r.push(wellFormed(k, "a"));
  mod.line(`val R = and { ${r.join(", ")} }`);
  const local = entries(c.properties?.invariants).map(([, t]) => sub(t, { s: "c" }));
  mod.line(`val L = and { true, ${local.join(", ")} }`);

  // P: the component's own fairness: it reads, and takes its fair events.
  const fair = [];
  for (const [port, p] of entries(c.in)) {
    fair.push(`weakFair(c_${port}_read, vars)`);
    if (p.close !== undefined) fair.push(`weakFair(c_${port}_close, vars)`);
  }
  if (c.events !== undefined) {
    fair.push(
      `${c.events.all}.filter(e => ${sub(c.events.fair, { e: "e" })}).forall(e => weakFair(c_event_of(e), vars))`,
    );
  }
  mod.line(`temporal fairness = and { ${fair.join(", ")} }`);
  if (k.progress !== undefined) {
    const pending = sub(k.progress.pending, { s: "a", k: "k" });
    mod.line(
      `temporal P = fairness implies ${k.progress.steps}.forall(k => (${pending}).leadsTo(not(${pending})))`,
    );
  }
  mod.line(`temporal noDeadEnd = always(enabled(step))`);
  mod.line(`temporal fairnessSatisfiable = not(fairness)`);
  const witnesses = entries(c.properties?.witnesses);
  for (const [w, t] of witnesses) mod.line(`val W_${w} = ${sub(t, { s: "c", a: "a" })}`);

  const id = `${cName}/${aName}`;
  const checks = [
    { name: `R:${id}`, invariant: "R" },
    { name: `L:${cName}`, invariant: "L" },
    ...(k.progress === undefined ? [] : [{ name: `P:${id}`, temporal: "P" }]),
    { name: `V:${id}:noDeadEnd`, temporal: "noDeadEnd" },
    { name: `V:${id}:fairness`, temporal: "fairnessSatisfiable", expect: "violation" },
    ...witnesses.map(([w]) => ({ name: `W:${id}:${w}`, invariant: `W_${w}`, expect: "violation" })),
  ];
  return { name, text: mod.text(), checks };
}

/** The module of the contracts composed, with the assumptions and observers, and its checks. */
function systemModule(m, name) {
  const contracts = entries(m.contracts);
  const observers = entries(m.observers);
  // Which assumption monitors each link, at its reader: that of the component refining the reader.
  const assumed = new Map();
  for (const c of Object.values(m.components ?? {})) {
    for (const contract of c.contracts) {
      for (const [port, a] of entries(c.assumes)) {
        for (const [link, l] of entries(m.links)) {
          if (l.to === `${contract}.${port}`) assumed.set(link, [a, m.assumptions[a]]);
        }
      }
    }
  }
  const imports = new Set([
    ...(m.modules?.vocabulary ?? []),
    ...contracts.map(([, k]) => k.module),
    ...[...assumed.values()].map(([, a]) => a.module),
    ...observers.map(([, o]) => o.module),
  ]);
  const mod = new Module(name, imports);
  for (const [constant, type] of entries(m.constants)) mod.line(`const ${constant}: ${type}`);
  mod.line();
  const linkOf = (part, dir, port) =>
    entries(m.links).find(([, l]) => l[dir === "out" ? "from" : "to"] === `${part}.${port}`)[0];
  const typeOf = (link) => {
    const [part, port] = m.links[link].from.split(".");
    return m.contracts[part].out[port].type;
  };
  for (const [k, c] of contracts) mod.variable(`p_${k}`, c.state);
  for (const link of Object.keys(m.links ?? {})) mod.variable(`l_${link}`, linkType(typeOf(link)));
  for (const [link, [, a]] of assumed) {
    mod.variable(`m_${link}`, a.state);
    mod.variable(`broke_${link}`, "bool");
  }
  for (const [o, ob] of observers) mod.variable(`o_${o}`, ob.state);
  mod.line(`val vars = (${mod.vars.join(", ")})`);
  mod.line();
  const init = {};
  for (const [k, c] of contracts) init[`p_${k}`] = c.init;
  for (const link of Object.keys(m.links ?? {})) init[`l_${link}`] = LINK_INIT;
  for (const [link, [, a]] of assumed) {
    init[`m_${link}`] = a.init;
    init[`broke_${link}`] = "false";
  }
  for (const [o, ob] of observers) init[`o_${o}`] = ob.init;
  mod.line(`action init = ${mod.assign(init)}`);

  /** The observers' updates for an event (`send`, `read` or `close`) on `link`. */
  const taps = (link, event, msg) => {
    const set = {};
    for (const [o, ob] of observers) {
      const t = ob.taps?.[link]?.[event];
      if (t !== undefined) set[`o_${o}`] = sub(t, { s: `o_${o}`, m: msg });
    }
    return set;
  };
  const actions = [];
  const fair = [];
  for (const [kName, k] of contracts) {
    const s = `p_${kName}`;
    for (const [port, p] of entries(k.in)) {
      const link = linkOf(kName, "in", port);
      const l = `l_${link}`;
      const set = {
        [s]: sub(p.receive, { s, m: "m" }),
        [l]: `{ ...${l}, q: ${l}.q.tail() }`,
        ...taps(link, "read", "m"),
      };
      if (assumed.has(link)) {
        const [, a] = assumed.get(link);
        set[`m_${link}`] = sub(a.sent, { s: `m_${link}`, m: "m" });
        set[`broke_${link}`] = `(broke_${link} or not(${sub(a.may, { s: `m_${link}`, m: "m" })}))`;
      }
      const guard = p.while === undefined ? "" : `${sub(p.while, { s })}, `;
      mod.line(`action ${kName}_${port}_read = all {`);
      mod.line(`  ${guard}${l}.q.length() > 0,`);
      mod.line(`  val m = ${l}.q.head()`);
      mod.line(`  ${mod.assign(set)},`);
      mod.line(`}`);
      actions.push(`${kName}_${port}_read`);
      fair.push(`weakFair(${kName}_${port}_read, vars)`);
      const [sender, sport] = m.links[link].from.split(".");
      if (m.contracts[sender].out[sport].close !== undefined) {
        const setc = { [l]: `{ ...${l}, closeRead: true }` };
        if (p.close !== undefined) setc[s] = sub(p.close, { s });
        if (assumed.has(link)) {
          const [, a] = assumed.get(link);
          setc[`m_${link}`] = sub(a.close, { s: `m_${link}` });
        }
        mod.line(
          `action ${kName}_${port}_closeRead = all { ${l}.closed, ${l}.q.length() == 0, not(${l}.closeRead), ${mod.assign(setc)} }`,
        );
        actions.push(`${kName}_${port}_closeRead`);
        fair.push(`weakFair(${kName}_${port}_closeRead, vars)`);
      }
    }
    for (const [port, p] of entries(k.out)) {
      const link = linkOf(kName, "out", port);
      const l = `l_${link}`;
      const set = {
        [s]: sub(p.sent, { s, m: "m" }),
        [l]: `{ ...${l}, q: ${l}.q.append(m) }`,
        ...taps(link, "send", "m"),
      };
      mod.line(`action ${kName}_${port}_send_of(m) = all {`);
      mod.line(`  not(${l}.closed),`);
      mod.line(`  ${sub(p.may, { s, m: "m" })},`);
      mod.line(`  ${mod.assign(set)},`);
      mod.line(`}`);
      mod.line(
        `action ${kName}_${port}_send = { nondet m = ${p.universe}.oneOf() ${kName}_${port}_send_of(m) }`,
      );
      actions.push(`${kName}_${port}_send`);
      if (p.close !== undefined) {
        const setc = {
          [s]: sub(p.close, { s }),
          [l]: `{ ...${l}, closed: true }`,
          ...taps(link, "close", ""),
        };
        mod.line(`action ${kName}_${port}_close = all { not(${l}.closed), ${mod.assign(setc)} }`);
        actions.push(`${kName}_${port}_close`);
      }
    }
    if (k.progress !== undefined) {
      const pr = k.progress;
      const sends = Object.entries(pr.answers).map(
        ([port, t]) =>
          `{ nondet m = ${sub(t, { s, k: "k" })}.oneOf() ${kName}_${port}_send_of(m) }`,
      );
      mod.line(
        `action ${kName}_step_of(k) = all { ${sub(pr.pending, { s, k: "k" })}, any { ${sends.join(", ")} } }`,
      );
      fair.push(`${pr.steps}.forall(k => weakFair(${kName}_step_of(k), vars))`);
    }
  }
  const finals = contracts.map(([kName, k]) => sub(k.final, { s: `p_${kName}` }));
  mod.line(`/** Every part may stop here: nothing more happens. */`);
  mod.line(`action finished = all { ${finals.join(", ")}, ${mod.assign({})} }`);
  actions.push("finished");
  mod.line(`action step = any { ${actions.join(", ")} }`);
  mod.line();

  mod.line(
    `val A = and { true, ${[...assumed.keys()].map((link) => `not(broke_${link})`).join(", ")} }`,
  );
  const invariants = observers.flatMap(([o, ob]) =>
    entries(ob.invariants).map(([, t]) => sub(t, { s: `o_${o}` })),
  );
  const formed = contracts
    .filter(([, k]) => k.progress !== undefined)
    .map(([kName, k]) => wellFormed(k, `p_${kName}`));
  mod.line(`val S = and { true, ${[...invariants, ...formed].join(", ")} }`);
  mod.line(`temporal fairness = and { true, ${fair.join(", ")} }`);
  const progress = observers
    .filter(([, ob]) => ob.progress !== undefined)
    .map(([o, ob]) => {
      const pending = sub(ob.progress.pending, { s: `o_${o}`, k: "k" });
      return `${ob.progress.steps}.forall(k => (${pending}).leadsTo(not(${pending})))`;
    });
  mod.line(`temporal progress = fairness implies and { true, ${progress.join(", ")} }`);
  mod.line(`temporal noDeadEnd = always(enabled(step))`);
  mod.line(`temporal fairnessSatisfiable = not(fairness)`);
  const witnesses = observers.flatMap(([o, ob]) =>
    entries(ob.witnesses).map(([w, t]) => [`${o}:${w}`, `W_${o}_${w}`, sub(t, { s: `o_${o}` })]),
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
  return { name, text: mod.text(), checks };
}

/**
 * Generates the obligations of `manifest` (a file name in spec/) into
 * generated/parts/<prefix>/, and returns their checks: each with its module
 * file, its instance's main module, the invariant or temporal property, and
 * what TLC must find (`ok` unless the manifest expects a violation).
 */
export function derive(manifest, { coverage = true } = {}) {
  const m = JSON.parse(readFileSync(join(spec, manifest), "utf8"));
  const errors = checkManifest(m, { coverage });
  if (errors.length > 0) return { errors, checks: [] };
  const prefix = basename(manifest, ".json");
  const dir = join(spec, "generated", "parts", prefix);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const modules = [];
  for (const [cName, c] of entries(m.components)) {
    for (const aName of c.contracts) modules.push(componentModule(m, cName, aName));
  }
  modules.push(systemModule(m, `S_${prefix}`));
  const checks = [];
  for (const mod of modules) {
    let text = mod.text;
    for (const [instance, constants] of entries(m.instances)) {
      const values = Object.entries(constants)
        .map(([k, v]) => `${k} = ${String(v)}`)
        .join(", ");
      const instantiated = values === "" ? mod.name : `${mod.name}(${values})`;
      text += `\nmodule ${mod.name}_${instance} {\n  import ${instantiated}.* from "./${mod.name}"\n}\n`;
      for (const check of mod.checks) {
        const expect = m.expect?.[check.name] ?? check.expect ?? "ok";
        checks.push({
          ...check,
          name: `${check.name}#${instance}`,
          expect,
          dir: join("generated", "parts", prefix),
          file: `${mod.name}.qnt`,
          main: `${mod.name}_${instance}`,
        });
      }
    }
    writeFileSync(join(dir, `${mod.name}.qnt`), text);
  }
  return { errors, checks };
}
