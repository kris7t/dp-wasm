// Derives the obligations of verifying the system by parts (see "Verifying
// the system by parts" in docs/formal-verification.md) from a manifest
// (system.json): it checks that the manifest covers the system, generates
// Quint modules for the obligations into generated/parts/, and lists the
// checks to run on them.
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
// Expressions are Quint templates (see "The manifest" in the document).
//
// Obligations (see the document's table), each on an abstract instance (a
// lease i, the others summarised), with Sim checking the abstraction:
// - for each component and contract: R (it sends only what the contract
//   allows, reads every message its assumption allows, and the contract's
//   fair steps are enabled while pending), Cover (the representatives stand
//   for every lease), L (its local properties), P (under its own fairness,
//   each fair step of the contract is taken), V (no dead ends, fairness
//   satisfiable) and its witnesses;
// - for each composition of contracts some check needs: A (each assumption
//   holds of what its component's contract reads), S (the observers'
//   invariants; under the contracts' fairness, the observers' progress), V
//   and witnesses.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

import { componentModules, systemModules } from "./generate.mjs";

export const spec = import.meta.dirname;
const root = join(spec, "..");
/** Quint: the repository's, or $QUINT's (for a copy of spec/ elsewhere). */
export const quint = process.env.QUINT ?? join(root, "node_modules", ".bin", "quint");

const KEYS = {
  manifest: [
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
    "shared",
    "entry",
    "effects",
    "running",
    "final",
    "events",
    "globalEvents",
    "in",
    "out",
    "assumes",
    "contracts",
    "properties",
  ],
  contract: ["module", "outside", "shared", "entry", "final", "in", "out", "progress"],
  assumption: [
    "module",
    "shared",
    "entry",
    "final",
    "type",
    "may",
    "sent",
    "universe",
    "mayGlobal",
    "sentGlobal",
    "globalUniverse",
    "observes",
  ],
  observer: ["module", "shared", "entry", "taps", "invariants", "progress", "witnesses"],
  events: ["type", "all", "step", "fair"],
  globalEvents: ["type", "all", "guard", "each", "after", "fair"],
  componentIn: ["type", "about", "each", "after"],
  componentOut: ["type"],
  contractIn: ["type", "about", "global"],
  contractOut: ["type", "may", "sent", "universe", "mayGlobal", "sentGlobal", "globalUniverse"],
};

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
    for (const what of ["events", "globalEvents"]) {
      if (c[what] === undefined) continue;
      keys(`${name}.${what}`, c[what], KEYS[what]);
      if (c[what].type === undefined) errors.push(`${name}.${what}: no type`);
    }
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
        for (const out of Object.keys(a.observes ?? {})) {
          if (c.out?.[out] === undefined)
            errors.push(`${name}.${port}: ${assumption} observes no port ${out}`);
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
    ...(m.modules?.refine ?? []),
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

/**
 * Generates the obligations of `manifest` (a file name in spec/) into
 * generated/parts/<prefix>/, and returns their checks: each with its module
 * file, the invariant or temporal property, and what TLC (or, for a
 * symbolic check, Apalache) must find (`ok` unless the manifest expects a
 * violation).
 */
export function derive(manifest, { coverage = true } = {}) {
  const m = JSON.parse(readFileSync(join(spec, manifest), "utf8"));
  const errors = checkManifest(m, { coverage });
  if (errors.length > 0) return { errors, checks: [] };
  const prefix = basename(manifest, ".json");
  const dir = join(spec, "generated", "parts", prefix);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const types = typeDefinitions(m);
  const modules = [];
  for (const [cName, c] of entries(m.components)) {
    for (const aName of c.contracts) {
      try {
        modules.push(...componentModules(m, cName, aName, types));
      } catch (error) {
        errors.push(error.message);
      }
    }
  }
  try {
    modules.push(...systemModules(m, prefix, types));
  } catch (error) {
    errors.push(error.message);
  }
  const checks = [];
  for (const mod of modules) {
    for (const check of mod.checks) {
      const expect = m.expect?.[check.name] ?? check.expect ?? "ok";
      checks.push({
        ...check,
        expect,
        dir: join("generated", "parts", prefix),
        file: `${mod.name}.qnt`,
        main: mod.name,
      });
    }
    writeFileSync(join(dir, `${mod.name}.qnt`), mod.text);
  }
  return { errors, checks };
}

/**
 * The type definitions of the manifest's modules, by name, as Quint's IR
 * has them (a name defined differently in two modules maps to null).
 */
function typeDefinitions(m) {
  const modules = new Set([
    ...(m.modules?.vocabulary ?? []),
    ...[
      ...Object.values(m.components ?? {}),
      ...Object.values(m.contracts ?? {}),
      ...Object.values(m.assumptions ?? {}),
      ...Object.values(m.observers ?? {}),
    ].map((p) => p.module),
  ]);
  const dir = mkdtempSync(join(tmpdir(), "dp-wasm-types-"));
  try {
    // Quint takes relative paths only.
    const imports = [...modules].map(
      (n) => `  import ${n} as T_${n} from "${relative(dir, join(spec, n))}"`,
    );
    writeFileSync(join(dir, "types.qnt"), `module types {\n${imports.join("\n")}\n}\n`);
    const run = spawnSync(quint, ["parse", join(dir, "types.qnt"), "--out", join(dir, "ir.json")], {
      encoding: "utf8",
    });
    if (run.status !== 0) throw new Error(`quint parse: ${run.stdout}${run.stderr}`);
    const ir = JSON.parse(readFileSync(join(dir, "ir.json"), "utf8"));
    const types = new Map();
    const strip = (t) => JSON.stringify(t, (k, v) => (k === "id" ? undefined : v));
    for (const mod of ir.modules) {
      for (const d of mod.declarations) {
        if (d.kind !== "typedef" || d.type === undefined) continue;
        const known = types.get(d.name);
        types.set(d.name, known === undefined || strip(known) === strip(d.type) ? d.type : null);
      }
    }
    return types;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
