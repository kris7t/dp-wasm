// Sampling traces of the Quint models for checks and replay, with weights,
// and measuring what they cover.
//
// A model's simulated instance is described by a JSON file (e.g.
// leases_sim.json): the module and its constants, and weights for the
// actions of its `step`. From it, `generate` writes a module (into
// spec/generated/, which git ignores) with a `simStep` that lists each action
// of `step` as many times as its weight: the simulator picks among enabled
// actions uniformly, and Quint has no other way to weight them. `simStep`
// allows exactly the transitions `step` does, so model checking (which uses
// `step`) is unaffected; only how likely each trace is changes.
//
// Coverage (`features`) is model-independent, computed from the traces alone:
// - `A action`: each action taken;
// - `S path=value`: each value of each enum-like leaf of the state (booleans,
//   variants, small numbers), with map keys and list positions erased, and
//   `S path{}=...` each record's combination of them;
// - `T action -> S ...`: each state feature an action makes true.
// The model says which actions and values there are (the actions of `step`,
// and the values its state's types allow), which `check.mjs` requires the
// sample to reach, but those the instance lists as `unreachable`. Of the
// combinations and transitions, the model can't say which are reachable:
// they are only reported (`check.mjs --estimate`).
//
// The instance's plan says how many traces of each step to sample: mostly
// weighted ones, some uniform ones (see leases_sim.json); `check.mjs` checks
// what they cover against a committed baseline.
//
// Usage: node spec/mbt.mjs plan <config> <seed> <out-dir>: samples the plan.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const spec = dirname(fileURLToPath(import.meta.url));
const quint = join(spec, "..", "node_modules", ".bin", "quint");

function run(args, { quiet = false } = {}) {
  const stdio = quiet ? ["ignore", "ignore", "pipe"] : "pipe";
  const result = spawnSync(quint, args, { cwd: spec, encoding: "utf8", stdio });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, output: (result.stdout ?? "") + result.stderr };
}

/** Reads a simulated instance's description, e.g. `leases_sim`. */
export function readConfig(name) {
  return { name, ...JSON.parse(readFileSync(join(spec, `${name}.json`), "utf8")) };
}

/**
 * What the compiled model says: the actions `step` lists, by name, and the
 * values its state's types allow (see `typeValues`).
 */
function compiled(file, main, model) {
  // Written to a file: through a pipe, the CLI exits before all of it is
  // written. (It prints it all the same.)
  const out = join(mkdtempSync(join(tmpdir(), "dp-wasm-ir-")), "ir.json");
  const { status, output } = run(
    ["compile", "--target=json", `--main=${main}`, `--out=${out}`, file],
    {
      quiet: true,
    },
  );
  if (status !== 0) throw new Error(`quint compile failed:\n${output}`);
  const ir = JSON.parse(readFileSync(out, "utf8"));
  rmSync(dirname(out), { recursive: true });
  const declarations = ir.modules.flatMap((module) => module.declarations);
  const names = new Set(["step", `${main}::${model}::step`]);
  const step = declarations.find((d) => d.kind === "def" && names.has(d.name));
  if (step?.expr.opcode !== "actionAny" || step.expr.args.some((a) => a.kind !== "name")) {
    throw new Error("`step` must be `any { ... }` over named actions");
  }
  return {
    actions: step.expr.args.map((a) => a.name.split("::").at(-1)),
    values: typeValues(declarations),
  };
}

/**
 * The state features (`S path=value`, as `features` names them) that the
 * types of the state variables allow: each variant of each sum type, and
 * `true` and `false` of each boolean, wherever they occur.
 */
function typeValues(declarations) {
  const aliases = new Map(
    declarations
      .filter((d) => d.kind === "typedef" && d.type !== undefined)
      .map((d) => [d.name.split("::").at(-1), d.type]),
  );
  const out = new Set();
  const walk = (type, path) => {
    switch (type.kind) {
      case "const":
        walk(aliases.get(type.name.split("::").at(-1)), path);
        break;
      case "bool":
        out.add(`S ${path}=true`);
        out.add(`S ${path}=false`);
        break;
      case "sum":
        for (const { fieldName, fieldType } of type.fields.fields) {
          out.add(`S ${path}=${fieldName}`);
          const unit = fieldType.kind === "tup" && fieldType.fields.fields.length === 0;
          if (!unit) walk(fieldType, `${path}.${fieldName}`);
        }
        break;
      case "rec":
        for (const { fieldName, fieldType } of type.fields.fields)
          walk(fieldType, `${path}.${fieldName}`);
        break;
      case "fun":
        walk(type.res, `${path}.*`);
        break;
      case "set":
      case "list":
        walk(type.elem, `${path}[]`);
        break;
    }
  };
  for (const variable of declarations.filter((d) => d.kind === "var")) {
    walk(variable.typeAnnotation, variable.name.split("::").at(-1));
  }
  return out;
}

const generated = new Map();

/**
 * Writes the instance's module, with its weighted `simStep`; returns its file
 * (relative to spec/), its module name, the actions of `step`, and the values
 * its state's types allow. Fails if the weights name an action `step`
 * doesn't list.
 */

export function generate(config) {
  const done = generated.get(config.name);
  if (done !== undefined) return done;
  const dir = join(spec, "generated");
  mkdirSync(dir, { recursive: true });
  const constants = Object.entries(config.constants)
    .map(([name, value]) => `${name} = ${value}`)
    .join(", ");
  const header =
    `// Generated by spec/mbt.mjs from ${config.name}.json: do not edit.\n` +
    `module ${config.name} {\n` +
    `  import ${config.model.module}(${constants}).* from "../${config.model.file.replace(/^\.\//, "")}"\n`;
  const file = join("generated", `${config.name}.qnt`);
  writeFileSync(join(spec, file), `${header}}\n`);
  const { actions, values } = compiled(file, config.name, config.model.module);
  const { default: fallback, actions: weights } = config.weights;
  const unknown = Object.keys(weights).filter((name) => !actions.includes(name));
  if (unknown.length > 0) throw new Error(`weights for actions not in step: ${unknown.join(", ")}`);
  const branches = actions.flatMap((name) => Array(weights[name] ?? fallback).fill(name));
  writeFileSync(
    join(spec, file),
    `${header}\n  // Each action of \`step\` as many times as its weight.\n` +
      `  action simStep = any {\n${branches.map((b) => `    ${b},\n`).join("")}  }\n}\n`,
  );
  const result = { file, main: config.name, actions, values };
  generated.set(config.name, result);
  return result;
}

/**
 * Simulates the instance with `step` (uniform) or `simStep` (weighted), and
 * writes `traces` ITF traces with MBT metadata into `out`, if given.
 */
export function sample(config, { seed, traces, maxSteps, out, step = "simStep", invariant }) {
  const { file, main } = generate(config);
  // Without `out`, it stops at the first trace that violates the invariant.
  if (out !== undefined) mkdirSync(out, { recursive: true });
  const itf =
    out === undefined
      ? []
      : ["--mbt", `--n-traces=${String(traces)}`, `--out-itf=${join(out, "trace_{seq}.itf.json")}`];
  const { status, output } = run([
    "run",
    file,
    `--main=${main}`,
    `--step=${step}`,
    ...(invariant === undefined ? ["--no-invariant"] : [`--invariant=${invariant}`]),
    `--seed=${String(seed)}`,
    `--max-samples=${String(traces)}`,
    `--max-steps=${String(maxSteps)}`,
    ...itf,
  ]);
  return { ok: status === 0, output };
}

/**
 * Samples the instance as its plan says (`plan.samples`: how many traces of
 * which step), each sample with its own seed, into subdirectories of `out`.
 */
export function samplePlan(config, { seed, out, invariant }) {
  const outputs = [];
  for (const [index, { step, traces }] of config.plan.samples.entries()) {
    const result = sample(config, {
      seed: seed + index,
      traces,
      maxSteps: config.plan.maxSteps,
      out: join(out, String(index)),
      step,
      invariant,
    });
    outputs.push(result.output);
    if (!result.ok) return { ok: false, output: outputs.join("\n") };
  }
  return { ok: true, output: outputs.join("\n") };
}

/** The traces a plan sampled into `out`. */
export function readPlanTraces(out) {
  return readdirSync(out)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .flatMap((dir) => readTraces(join(out, dir)));
}

// ---------------------------------------------------------------------------
// Traces and coverage

/** Marks a decoded variant with a value: `{ [VARIANT]: tag, value }`. */
const VARIANT = Symbol("variant");

/** An ITF value as plain data; variants with a value marked (`VARIANT`), those without as their tag. */
function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value !== "object" || value === null) return value;
  if ("#bigint" in value) return Number(value["#bigint"]);
  if ("#set" in value) return value["#set"].map(decode);
  if ("#tup" in value) return value["#tup"].map(decode);
  if ("#map" in value) return new Map(value["#map"].map(([k, v]) => [decode(k), decode(v)]));
  if ("tag" in value && "value" in value && Object.keys(value).length === 2) {
    const inner = decode(value.value);
    return Array.isArray(inner) && inner.length === 0
      ? value.tag
      : { [VARIANT]: value.tag, value: inner };
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
}

/** The traces in `dir`: per state, the action taken and the decoded variables. */
export function readTraces(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => {
      const { states } = JSON.parse(readFileSync(join(dir, name), "utf8"));
      return {
        file: join(dir, name),
        states: states.map((state) => {
          const vars = {};
          for (const [key, value] of Object.entries(state)) {
            if (key === "#meta" || key.startsWith("mbt::")) continue;
            vars[key.split("::").at(-1)] = decode(value);
          }
          return { action: state["mbt::actionTaken"], vars };
        }),
      };
    });
}

function isVariant(value) {
  return typeof value === "object" && value !== null && VARIANT in value;
}

/** An enum-like leaf, as a feature's value; undefined for anything else. */
function leaf(value) {
  if (typeof value === "boolean" || typeof value === "string") return String(value);
  if (typeof value === "number") return value < 0 ? "<0" : value >= 2 ? "2+" : String(value);
  if (isVariant(value)) return value[VARIANT];
  return undefined;
}

function stateFeatures(value, path, out) {
  const own = leaf(value);
  if (own !== undefined) out.add(`S ${path}=${own}`);
  if (isVariant(value)) {
    stateFeatures(value.value, `${path}.${value[VARIANT]}`, out);
  } else if (Array.isArray(value)) {
    out.add(`S ${path}#len=${leaf(value.length)}`);
    for (const element of value) stateFeatures(element, `${path}[]`, out);
  } else if (value instanceof Map) {
    for (const element of value.values()) stateFeatures(element, `${path}.*`, out);
  } else if (typeof value === "object" && value !== null) {
    const combination = [];
    for (const [key, field] of Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) {
      stateFeatures(field, `${path}.${key}`, out);
      const fieldLeaf = leaf(field);
      if (fieldLeaf !== undefined && typeof field !== "number")
        combination.push(`${key}=${fieldLeaf}`);
    }
    if (combination.length > 1) out.add(`S ${path}{}=${combination.join(",")}`);
  }
}

function featuresOf(vars) {
  const out = new Set();
  for (const [name, value] of Object.entries(vars)) stateFeatures(value, name, out);
  return out;
}

/** The coverage features of a trace (see the top of this file). */
export function features(trace) {
  const out = new Set();
  let before = new Set();
  for (const [index, { action, vars }] of trace.states.entries()) {
    const now = featuresOf(vars);
    for (const feature of now) {
      out.add(feature);
      if (index > 0 && !before.has(feature)) out.add(`T ${action} -> ${feature}`);
    }
    if (index > 0) out.add(`A ${action}`);
    before = now;
  }
  return out;
}

export function coverage(traces) {
  const out = new Set();
  for (const trace of traces) for (const feature of features(trace)) out.add(feature);
  return out;
}

// ---------------------------------------------------------------------------

if (process.argv[1] !== undefined && basename(process.argv[1]) === "mbt.mjs") {
  const [command, name, seed, out] = process.argv.slice(2);
  if (command !== "plan" || out === undefined) {
    console.error("usage: node spec/mbt.mjs plan <config> <seed> <out-dir>");
    process.exit(2);
  }
  const result = samplePlan(readConfig(name), { seed: Number(seed), out });
  if (!result.ok) {
    console.error(result.output);
    process.exit(1);
  }
}
