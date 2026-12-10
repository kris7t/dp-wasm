// Checks the obligations of verifying the system by parts with TLC (see
// "Verifying the system by parts" in docs/formal-verification.md). Derives
// them from system.json, refusing a manifest that doesn't cover the system,
// and checks each: it must hold, or fail where the manifest expects it (a
// witness, or fairness shown satisfiable). Then derives those of
// circular.json, a check of the method, whose progress must fail. A check
// that fails on the concrete instance but holds on the abstract one fails
// the run: the abstract instance has every behaviour the concrete one
// projects onto, so that is a fault of the abstraction. Then seeds each bug
// of parts-mutants.json into a copy of the models (or of the generator, for
// a bug in it), one at a time, and checks that every variant of the check it
// names fails.
//
// TLC uses every core: run nothing else heavy next to it. Needs Java.
//
//     node spec/obligations.mjs [--no-mutants] [check or mutant name...]
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { derive, spec } from "./compose.mjs";

const quint = join(spec, "..", "node_modules", ".bin", "quint");
const mutants = JSON.parse(readFileSync(join(spec, "parts-mutants.json"), "utf8"));
const args = process.argv.slice(2);
const withMutants = !args.includes("--no-mutants");
const only = args.filter((a) => !a.startsWith("--"));
const selected = (list, name) =>
  only.length === 0 ? list : list.filter((x) => only.some((o) => name(x).startsWith(o)));

/** Runs `check` in a copy of spec/ at `dir`: what TLC found, and how many states. */
function verify(dir, check) {
  const property =
    check.invariant !== undefined
      ? `--invariant=${check.invariant}`
      : `--temporal=${check.temporal}`;
  const run = spawnSync(
    quint,
    ["verify", check.file, `--main=${check.main}`, "--backend=tlc", property, "--verbosity=3"],
    { cwd: join(dir, check.dir), encoding: "utf8", maxBuffer: 1 << 28 },
  );
  if (run.error !== undefined) throw run.error;
  const output = run.stdout + run.stderr;
  const violated = /^\[violation\]/m.test(output);
  const ok = /^\[ok\]/m.test(output);
  // The last count: TLC also reports its progress on the way.
  const counts = [...output.matchAll(/([\d,]+) distinct states found/g)];
  const states = counts.at(-1)?.[1]?.replaceAll(",", "") ?? "?";
  return { result: violated ? "violation" : ok ? "ok" : "error", states, output };
}

/**
 * A copy of the models and the generated obligations, so that a seeded bug
 * never touches them; with `tools`, also the generator and the manifests, to
 * generate the obligations anew in the copy.
 */
function copy(tools = false) {
  const dir = mkdtempSync(join(tmpdir(), "dp-wasm-obligations-"));
  const wanted = (n) =>
    n.endsWith(".qnt") || (tools && (n.endsWith(".mjs") || n.endsWith(".json")));
  for (const name of readdirSync(spec).filter(wanted)) {
    cpSync(join(spec, name), join(dir, name));
  }
  cpSync(join(spec, "generated", "parts"), join(dir, "generated", "parts"), { recursive: true });
  return dir;
}

/** Generates the obligations of system.json anew in `dir`, with its generator; their checks. */
function deriveIn(dir) {
  const script = `import(${JSON.stringify(join(dir, "compose.mjs"))}).then(({ derive }) => {
    const r = derive("system.json", { coverage: false });
    console.log(JSON.stringify(r));
  });`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
  });
  if (run.status !== 0) return { errors: [run.stderr], checks: [] };
  return JSON.parse(run.stdout);
}

let failed = 0;
const derived = [];
for (const [manifest, coverage] of [
  ["system.json", true],
  ["circular.json", false],
]) {
  const { errors, checks } = derive(manifest, { coverage });
  for (const error of errors) console.log(`FAIL ${manifest}: ${error}`);
  failed += errors.length;
  derived.push(
    ...checks.map((c) => ({ ...c, name: `${manifest.replace(/\.json$/, "")}:${c.name}` })),
  );
}

const results = new Map();
const work = copy();
try {
  for (const check of selected(derived, (c) => c.name)) {
    const started = Date.now();
    const { result, states, output } = verify(work, check);
    results.set(check.name, result);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const good = result === check.expect;
    console.log(
      `${good ? "ok  " : "FAIL"} ${check.name}: ${result} (${states} states, ${seconds} s)`,
    );
    if (!good) {
      failed++;
      console.log(output);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

// The abstract instance must find every violation the concrete one does, but
// a dead end (its steps about other leases may keep the projection going).
for (const [name, result] of results) {
  const [base, variant] = name.split("#");
  if (variant === "abstract" || base.includes(":noDeadEnd") || result !== "violation") continue;
  const abstract = results.get(`${base}#abstract`);
  if (abstract !== undefined && abstract !== "violation") {
    console.log(
      `FAIL ${base}: the concrete instance (${variant}) finds a violation the abstract one misses`,
    );
    failed++;
  }
}

if (withMutants) {
  for (const mutant of selected(mutants, (m) => m.name)) {
    const inGenerator = mutant.file.endsWith(".mjs");
    let checks = derived.filter((c) => c.name.split("#")[0] === `system:${mutant.check}`);
    if (checks.length === 0) {
      console.log(`FAIL ${mutant.name}: no check ${mutant.check}`);
      failed++;
      continue;
    }
    const dir = copy(inGenerator);
    try {
      const file = join(dir, mutant.file);
      const original = readFileSync(file, "utf8");
      const found = original.split(mutant.old).length - 1;
      if (found !== 1) {
        console.log(
          `FAIL ${mutant.name}: its text is found ${String(found)} times in ${mutant.file}`,
        );
        failed++;
        continue;
      }
      writeFileSync(file, original.replace(mutant.old, mutant.new));
      if (inGenerator) {
        const regenerated = deriveIn(dir);
        if (regenerated.errors.length > 0) {
          console.log(`FAIL ${mutant.name}: the generator fails: ${regenerated.errors.join("; ")}`);
          failed++;
          continue;
        }
        checks = regenerated.checks.filter((c) => c.name.split("#")[0] === mutant.check);
      }
      // Every variant must catch it: the abstract instance has every
      // behaviour of the concrete one, so missing what the concrete catches
      // would be a fault of the abstraction.
      const results = checks.map((check) => verify(dir, check).result);
      const caught = results.every((result) => result === "violation");
      console.log(
        `${caught ? "ok  " : "FAIL"} ${mutant.name}: ${caught ? "caught" : results.join(", ")} by ${mutant.check}`,
      );
      if (!caught) failed++;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

if (failed > 0) {
  console.log(`${String(failed)} failed`);
  process.exitCode = 1;
}
