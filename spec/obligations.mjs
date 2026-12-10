// Checks the obligations of verifying the system by parts with TLC (see
// "Verifying the system by parts" in docs/formal-verification.md), as
// obligations.json lists them: each check must hold, or, if it expects a
// violation (a witness, or the circular progress example), fail. Then seeds
// each bug of the list into a copy of the models, one at a time, and checks
// that the check it names fails.
//
// TLC uses every core: run nothing else heavy next to it. Needs Java.
//
//     node spec/obligations.mjs [--no-mutants] [name...]
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const spec = import.meta.dirname;
const quint = join(spec, "..", "node_modules", ".bin", "quint");
const { checks, mutants } = JSON.parse(readFileSync(join(spec, "obligations.json"), "utf8"));
const args = process.argv.slice(2);
const withMutants = !args.includes("--no-mutants");
const only = args.filter((a) => !a.startsWith("--"));
const selected = (list) => (only.length === 0 ? list : list.filter((x) => only.includes(x.name)));

/** Runs `check` in `dir`: whether TLC found a violation, and the states it found. */
function verify(dir, check) {
  const property =
    check.invariant !== undefined
      ? `--invariant=${check.invariant}`
      : `--temporal=${check.temporal}`;
  const run = spawnSync(
    quint,
    ["verify", check.file, `--main=${check.main}`, "--backend=tlc", property, "--verbosity=3"],
    { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 },
  );
  if (run.error !== undefined) throw run.error;
  const output = run.stdout + run.stderr;
  const violated = /^\[violation\]/m.test(output);
  const ok = /^\[ok\]/m.test(output);
  const states = /([\d,]+) distinct states found/.exec(output)?.[1]?.replaceAll(",", "") ?? "?";
  return { result: violated ? "violation" : ok ? "ok" : "error", states, output };
}

/** A copy of the models, so that a seeded bug never touches them. */
function copy() {
  const dir = mkdtempSync(join(tmpdir(), "dp-wasm-obligations-"));
  for (const name of readdirSync(spec).filter((n) => n.endsWith(".qnt"))) {
    cpSync(join(spec, name), join(dir, name));
  }
  return dir;
}

let failed = 0;
const work = copy();
try {
  for (const check of selected(checks)) {
    const expect = check.expect ?? "ok";
    const started = Date.now();
    const { result, states, output } = verify(work, check);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const good = result === expect;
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
  for (const mutant of selected(mutants)) {
    const check = checks.find((c) => c.name === mutant.check);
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
      const { result } = verify(dir, check);
      const caught = result === "violation";
      console.log(
        `${caught ? "ok  " : "FAIL"} ${mutant.name}: ${caught ? "caught" : result} by ${check.name}`,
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
