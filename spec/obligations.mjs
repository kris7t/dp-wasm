// Checks the obligations of verifying the system by parts with TLC (see
// "Verifying the system by parts" in docs/formal-verification.md). Derives
// them from system.json, refusing a manifest that doesn't cover the system,
// and checks each: it must hold, or fail where the manifest expects it (a
// witness, or fairness shown satisfiable). Then derives those of
// circular.json, a check of the method, whose progress must fail. Then
// seeds each bug of parts-mutants.json into a copy of the models, one at a
// time, and checks that the check it names fails.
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
  const states = /([\d,]+) distinct states found/.exec(output)?.[1]?.replaceAll(",", "") ?? "?";
  return { result: violated ? "violation" : ok ? "ok" : "error", states, output };
}

/** A copy of the models and the generated obligations, so that a seeded bug never touches them. */
function copy() {
  const dir = mkdtempSync(join(tmpdir(), "dp-wasm-obligations-"));
  for (const name of readdirSync(spec).filter((n) => n.endsWith(".qnt"))) {
    cpSync(join(spec, name), join(dir, name));
  }
  cpSync(join(spec, "generated", "parts"), join(dir, "generated", "parts"), { recursive: true });
  return dir;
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

const work = copy();
try {
  for (const check of selected(derived, (c) => c.name)) {
    const started = Date.now();
    const { result, states, output } = verify(work, check);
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

if (withMutants) {
  for (const mutant of selected(mutants, (m) => m.name)) {
    const checks = derived.filter((c) => c.name.split("#")[0] === `system:${mutant.check}`);
    if (checks.length === 0) {
      console.log(`FAIL ${mutant.name}: no check ${mutant.check}`);
      failed++;
      continue;
    }
    const dir = copy();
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
