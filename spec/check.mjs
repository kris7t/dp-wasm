// Checks the Quint models (see docs/formal-verification-plan.md): type checks
// them, runs their scenario tests, simulates each instance against its
// invariants with fixed seeds, and checks that the simulator reaches each
// witness (a state an invariant rules out), so that the invariants don't
// pass for want of reaching anything.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const spec = join(root, "spec");
const quint = join(root, "node_modules", ".bin", "quint");

const files = readdirSync(spec).filter((file) => file.endsWith(".qnt"));
const tests = files.filter((file) => file.endsWith("_test.qnt"));
const simulations = [
  {
    file: "leases_instances.qnt",
    main: "leases_sim",
    invariants: ["allInvariants"],
    witnesses: [
      "noCleanHonestJob",
      "noCrashReported",
      "noGiveUpWhileBooting",
      "noHostExitWithVms",
      "noStoppedLease",
      "noLostJob",
      "noFailedJob",
    ],
  },
];

const SEEDS = ["1", "2"];
const SAMPLES = "10000";
const STEPS = "50";

let failed = false;

function run(args) {
  const result = spawnSync(quint, args, { cwd: spec, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

function report(ok, what, output) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) {
    failed = true;
    console.log(output);
  }
}

for (const file of files) {
  const result = run(["typecheck", file]);
  report(result.status === 0, `${file}: typecheck`, result.output);
}
for (const file of tests) {
  const result = run(["test", file]);
  report(result.status === 0, `${file}: tests`, result.output);
}
for (const { file, main, invariants, witnesses } of simulations) {
  const simulate = (invariant, seed) =>
    run([
      "run",
      file,
      `--main=${main}`,
      `--invariant=${invariant}`,
      `--max-samples=${SAMPLES}`,
      `--max-steps=${STEPS}`,
      `--seed=${seed}`,
    ]);
  for (const invariant of invariants) {
    for (const seed of SEEDS) {
      const result = simulate(invariant, seed);
      report(result.status === 0, `${main}: ${invariant} (seed ${seed})`, result.output);
    }
  }
  for (const witness of witnesses) {
    const result = simulate(witness, SEEDS[0]);
    const reached = result.status !== 0 && result.output.includes("[violation]");
    report(reached, `${main}: reaches ${witness}`, result.output);
  }
}

process.exitCode = failed ? 1 : 0;
