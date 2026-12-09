/**
 * Traces of the Quint models (spec/), for replaying against the code: runs
 * `quint run --mbt` and decodes the ITF traces it writes
 * (https://apalache-mc.org/docs/adr/015adr-trace.html).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..", "..", "..");
const quint = join(root, "node_modules", ".bin", "quint");

/** One state of a trace: the action that led to it, its picks, and the variables. */
export interface TraceState {
  action: string;
  /** The nondeterministic values the action picked, by name. */
  picks: Record<string, unknown>;
  /** The state variables, by unqualified name. */
  vars: Record<string, unknown>;
}

export interface Trace {
  /** Where the trace was written, to look into when a replay fails. */
  file: string;
  states: TraceState[];
}

export interface TraceOptions {
  /** A file under spec/. */
  file: string;
  /** The module to simulate. */
  main: string;
  seed: number;
  traces: number;
  maxSteps: number;
}

/** Simulates a model, and returns the traces it took. */
export function modelTraces(options: TraceOptions): Trace[] {
  const out = mkdtempSync(join(tmpdir(), "dp-wasm-replay-"));
  const result = spawnSync(
    quint,
    [
      "run",
      options.file,
      `--main=${options.main}`,
      "--mbt",
      `--seed=${String(options.seed)}`,
      `--max-samples=${String(options.traces)}`,
      `--n-traces=${String(options.traces)}`,
      `--max-steps=${String(options.maxSteps)}`,
      `--out-itf=${join(out, "trace_{seq}.itf.json")}`,
    ],
    { cwd: join(root, "spec"), encoding: "utf8" },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`quint run failed:\n${result.stdout}${result.stderr}`);
  }
  return readdirSync(out)
    .filter((name) => name.endsWith(".itf.json"))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => readTrace(join(out, name)));
}

function readTrace(file: string): Trace {
  const itf = JSON.parse(readFileSync(file, "utf8")) as { states: Record<string, unknown>[] };
  const states = itf.states.map((state): TraceState => {
    const vars: Record<string, unknown> = {};
    let action = "";
    let picks: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(state)) {
      if (name === "#meta") continue;
      if (name === "mbt::actionTaken") action = value as string;
      else if (name === "mbt::nondetPicks") picks = pickedValues(decode(value));
      else vars[name.slice(name.lastIndexOf("::") + 2)] = decode(value);
    }
    return { action, picks, vars };
  });
  return { file, states };
}

/** The picks that were made: each is `Some(value)`, or `None` if the action didn't pick it. */
function pickedValues(picks: unknown): Record<string, unknown> {
  const made: Record<string, unknown> = {};
  for (const [name, pick] of Object.entries(picks as Record<string, unknown>)) {
    const { tag, value } = pick as { tag?: unknown; value?: unknown };
    if (tag === "Some") made[name] = value;
  }
  return made;
}

/**
 * An ITF value as plain data: integers as numbers, sets and lists as
 * arrays, maps as `Map`s, records as objects; a variant as its tag if it has
 * no value (`Crashed`), else as `{ tag, value }`.
 */
export function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value !== "object" || value === null) return value;
  const object = value as Record<string, unknown>;
  if ("#bigint" in object) return Number(object["#bigint"]);
  if ("#set" in object) return (object["#set"] as unknown[]).map(decode);
  if ("#tup" in object) return (object["#tup"] as unknown[]).map(decode);
  if ("#map" in object) {
    return new Map(
      (object["#map"] as [unknown, unknown][]).map(([k, v]) => [decode(k), decode(v)]),
    );
  }
  if ("tag" in object && "value" in object && Object.keys(object).length === 2) {
    const inner = decode(object["value"]);
    const tag = object["tag"];
    return Array.isArray(inner) && inner.length === 0 ? tag : { tag, value: inner };
  }
  return Object.fromEntries(Object.entries(object).map(([k, v]) => [k, decode(v)]));
}
