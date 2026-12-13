/**
 * Traces of the Quint models (spec/), for replaying against the code:
 * samples a model's simulated instance as its plan says (`spec/mbt.mjs`,
 * e.g. spec/leases_sim.json), and decodes the ITF traces it writes
 * (https://apalache-mc.org/docs/adr/015adr-trace.html).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..", "..", "..");

/** One state of a trace: the action that led to it, its picks, and the variables. */
export interface TraceState {
  action: string;
  /** The nondeterministic values the action picked, by name. */
  picks: Record<string, unknown>;
  /** The state variables, by unqualified name. */
  vars: Record<string, unknown>;
}

export interface Trace {
  /**
   * Where the trace was written, to look into when a replay fails: kept only
   * if `DP_WASM_KEEP_TRACES` is set, else removed as the process exits.
   */
  file: string;
  states: TraceState[];
}

/** Samples a simulated instance (`spec/<instance>.json`) with `seed`, and returns its traces. */
export function modelTraces(instance: string, seed: number): Trace[] {
  const out = mkdtempSync(join(tmpdir(), "dp-wasm-replay-"));
  // Each sample is hundreds of megabytes, and the mutants replay many.
  if (process.env["DP_WASM_KEEP_TRACES"] === undefined) {
    process.on("exit", () => {
      rmSync(out, { recursive: true, force: true });
    });
  }
  const result = spawnSync(
    process.execPath,
    [join(root, "spec", "mbt.mjs"), "plan", instance, String(seed), out],
    { encoding: "utf8" },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`sampling failed:\n${result.stdout}${result.stderr}`);
  const byNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  return readdirSync(out)
    .sort(byNumber)
    .flatMap((sample) =>
      readdirSync(join(out, sample))
        .filter((name) => name.endsWith(".itf.json"))
        .sort(byNumber)
        .map((name) => readTrace(join(out, sample, name))),
    );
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
