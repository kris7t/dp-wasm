// Checks the obligations of verifying the system by parts (see "Verifying
// the system by parts" in docs/formal-verification.md). Derives them from
// system.json, refusing a manifest that doesn't cover the system, and checks
// each: it must hold, or fail where the manifest expects it (a witness, or
// fairness shown satisfiable). TLC checks them on the abstract instances;
// Apalache checks, symbolically, that the concrete instances map onto them
// (Sim). Then derives those of circular.json, a check of the method, whose
// progress must fail. Each seeded bug of parts-mutants.json must still be
// found in its file, once.
//
// With --mutants, it instead seeds each bug into a copy of the models (or of
// the generator, for a bug in it), and checks that the check it names fails.
//
// With --changed=<git ref>, only the checks (or the bugs' checks) that a
// change since then may affect: those that read a changed model, and all of
// them if the generator, the runner, a manifest or the bugs changed.
//
// TLC uses every core, and Apalache runs on up to --jobs of them: run
// nothing else heavy next to it. Needs Java.
//
//     node spec/obligations.mjs [--no-sim] [--mutants] [--changed=REF] [--jobs=N] [name...]
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, totalmem } from "node:os";
import { dirname, join, relative } from "node:path";

import { derive, quint, spec } from "./compose.mjs";

const mutants = JSON.parse(readFileSync(join(spec, "parts-mutants.json"), "utf8"));
const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const withMutants = args.includes("--mutants");
const withSim = !args.includes("--no-sim");
const changedSince = option("changed");
// Apalache's checks run in parallel, each on a core with a 4 GiB heap.
const jobs =
  option("jobs") === undefined
    ? Math.max(1, Math.min(8, Math.floor(totalmem() / 2 ** 30 / 12)))
    : Number(option("jobs"));
const only = args.filter((a) => !a.startsWith("--"));
const selected = (list, name) =>
  only.length === 0 ? list : list.filter((x) => only.some((o) => name(x).startsWith(o)));

/** Runs `command`: its exit code, and its output and errors together. */
function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd });
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => chunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output: Buffer.concat(chunks).toString("utf8") }));
  });
}

/** Apalache, as Quint installed it (or $APALACHE). */
function apalache() {
  if (process.env.APALACHE !== undefined) return process.env.APALACHE;
  const home = join(homedir(), ".quint");
  const dist = readdirSync(home)
    .filter((n) => n.startsWith("apalache-dist-"))
    .sort()
    .at(-1);
  if (dist === undefined) throw new Error("no Apalache in ~/.quint: run `quint verify` once");
  return join(home, dist, "apalache", "bin", "apalache-mc");
}

/**
 * Runs `check` in a copy of spec/ at `dir`: what TLC found, and how many
 * states; or, for a symbolic check, what Apalache found of its invariants in
 * the start states (Quint compiles the module to TLA+ once, with its
 * Apalache server on `port`; Apalache then checks every invariant at once,
 * which `quint verify` can't: Apalache's answer outgrows what it reads).
 */
async function verify(dir, check, port) {
  const cwd = join(dir, check.dir);
  if (!check.symbolic) {
    const property =
      check.invariant !== undefined
        ? `--invariant=${check.invariant}`
        : `--temporal=${check.temporal}`;
    const args = ["verify", check.file, `--main=${check.main}`, "--backend=tlc", property];
    const { output } = await run(quint, [...args, "--verbosity=3"], cwd);
    const violated = /^\[violation\]/m.test(output);
    const ok = /^\[ok\]/m.test(output);
    // The last count: TLC also reports its progress on the way.
    const counts = [...output.matchAll(/([\d,]+) distinct states found/g)];
    const states = `${counts.at(-1)?.[1]?.replaceAll(",", "") ?? "?"} states`;
    return { result: violated ? "violation" : ok ? "ok" : "error", states, output };
  }
  const work = mkdtempSync(join(cwd, `${check.main}-`));
  const compiled = await run(
    quint,
    [
      "compile",
      "--target=tlaplus",
      check.file,
      `--main=${check.main}`,
      `--init=${check.init}`,
      `--invariant=${check.invariants.join(",")}`,
      `--server-endpoint=localhost:${String(port)}`,
    ],
    cwd,
  );
  // Quint prints Apalache's banner before the module.
  const at = compiled.output.search(/^-+ MODULE \w+ -+$/m);
  if (compiled.code !== 0 || at < 0) {
    return { result: "error", states: "symbolic", output: compiled.output };
  }
  const tla = compiled.output.slice(at);
  writeFileSync(join(work, `${/MODULE (\w+)/.exec(tla)[1]}.tla`), tla);
  const checked = await run(
    apalache(),
    [
      "check",
      "--init=q_init",
      "--next=q_step",
      `--inv=${check.invariants.join(",")}`,
      "--length=0",
      `--out-dir=${join(work, "out")}`,
      readdirSync(work).find((n) => n.endsWith(".tla")),
    ],
    work,
  );
  const output = checked.output;
  // Apalache numbers the invariants as given.
  const broken = [...output.matchAll(/state invariant (\d+) violated/g)].map(
    (match) => check.invariants[Number(match[1])],
  );
  const result = /EXITCODE: OK/.test(output) ? "ok" : broken.length > 0 ? "violation" : "error";
  const states = broken.length > 0 ? `symbolic; ${[...new Set(broken)].join(", ")}` : "symbolic";
  return { result, states, output };
}

/**
 * Runs `tasks`, each `{ symbolic, run(port) }`: TLC's one at a time (TLC
 * uses every core), then Apalache's in parallel, each with a server port of
 * its own.
 */
async function runTasks(tasks) {
  for (const task of tasks.filter((x) => !x.symbolic)) await task.run();
  const queue = tasks.filter((x) => x.symbolic);
  const worker = async (port) => {
    for (let task = queue.shift(); task !== undefined; task = queue.shift()) await task.run(port);
  };
  await Promise.all(Array.from({ length: jobs }, (_, k) => worker(8822 + k)));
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
    env: { ...process.env, QUINT: quint },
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

/** The checks of system.json, named as in parts-mutants.json. */
const systemChecks = derived
  .filter((c) => c.name.startsWith("system:"))
  .map((c) => ({ ...c, name: c.name.slice("system:".length) }));

/** The files of spec/ that `check`'s module reads, through its imports. */
function readBy(check) {
  const seen = new Set();
  const visit = (path) => {
    const name = relative(spec, path);
    if (seen.has(name)) return;
    seen.add(name);
    for (const [, from] of readFileSync(path, "utf8").matchAll(/import [^\n]* from "([^"]+)"/g)) {
      visit(join(dirname(path), `${from}.qnt`));
    }
  };
  visit(join(spec, check.dir, check.file));
  return seen;
}

/** The files changed since `ref`, relative to spec/, committed or not. */
function changedFiles(ref) {
  const git = (...a) => spawnSync("git", a, { cwd: spec, encoding: "utf8" }).stdout.split("\n");
  return new Set(
    [
      ...git("diff", "--name-only", "--relative", ref),
      ...git("ls-files", "--others", "--exclude-standard"),
    ].filter((n) => n !== ""),
  );
}

const TOOLS = [
  "compose.mjs",
  "generate.mjs",
  "obligations.mjs",
  "parts-mutants.json",
  "system.json",
  "circular.json",
];
const changed = changedSince === undefined ? undefined : changedFiles(changedSince);
/** Whether a change may affect `check` (or the bug seeded in `file`, for it). */
const affected = (check, file) =>
  changed === undefined ||
  TOOLS.some((n) => changed.has(n)) ||
  (file !== undefined && changed.has(file)) ||
  [...readBy(check)].some((n) => changed.has(n));

if (!withMutants) {
  const work = copy();
  try {
    const checks = selected(derived, (c) => c.name).filter(
      (c) => (withSim || !c.symbolic) && affected(c),
    );
    if (changed !== undefined) {
      console.log(`${String(checks.length)} of ${String(derived.length)} checks read a change`);
    }
    await runTasks(
      checks.map((check) => ({
        symbolic: check.symbolic,
        run: async (port) => {
          const started = Date.now();
          const { result, states, output } = await verify(work, check, port);
          const seconds = ((Date.now() - started) / 1000).toFixed(1);
          const good = result === check.expect;
          console.log(
            `${good ? "ok  " : "FAIL"} ${check.name}: ${result} (${states}, ${seconds} s)`,
          );
          if (!good) {
            failed++;
            console.log(output);
          }
        },
      })),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  // A seeded bug whose text is gone would be caught by nothing, silently.
  for (const mutant of mutants) {
    const found = readFileSync(join(spec, mutant.file), "utf8").split(mutant.old).length - 1;
    if (found !== 1) {
      console.log(
        `FAIL ${mutant.name}: its text is found ${String(found)} times in ${mutant.file}`,
      );
      failed++;
    }
    if (!systemChecks.some((c) => c.name === mutant.check)) {
      console.log(`FAIL ${mutant.name}: no check ${mutant.check}`);
      failed++;
    }
  }
} else {
  const tasks = [];
  for (const mutant of selected(mutants, (m) => m.name)) {
    const check = systemChecks.find((c) => c.name === mutant.check);
    if (check === undefined) {
      console.log(`FAIL ${mutant.name}: no check ${mutant.check}`);
      failed++;
      continue;
    }
    if (!affected(check, mutant.file)) {
      console.log(`skip ${mutant.name}: nothing it reads changed`);
      continue;
    }
    tasks.push({ symbolic: check.symbolic, run: (port) => seed(mutant, check, port) });
  }
  await runTasks(tasks);
}

/** Seeds `mutant` into a copy, and checks that `check` (or, for a bug in the generator, its new version) fails. */
async function seed(mutant, check, port) {
  const inGenerator = mutant.file.endsWith(".mjs");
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
      return;
    }
    writeFileSync(file, original.replace(mutant.old, mutant.new));
    let target = check;
    if (inGenerator) {
      const regenerated = deriveIn(dir);
      target = regenerated.checks.find((c) => c.name === mutant.check);
      if (regenerated.errors.length > 0 || target === undefined) {
        console.log(`FAIL ${mutant.name}: the generator fails: ${regenerated.errors.join("; ")}`);
        failed++;
        return;
      }
    }
    const { result } = await verify(dir, target, port);
    const caught = result === "violation";
    console.log(
      `${caught ? "ok  " : "FAIL"} ${mutant.name}: ${caught ? "caught" : result} by ${mutant.check}`,
    );
    if (!caught) failed++;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (failed > 0) {
  console.log(`${String(failed)} failed`);
  process.exitCode = 1;
}
